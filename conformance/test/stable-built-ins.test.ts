// Design section 22.3: built-in functions that are not immutable. A built-in
// function an expression calls directly is accepted only when it is IMMUTABLE, or
// STABLE with a result and arguments of plain number, date, time and boolean
// types. Any other is code an update can run: the table is not supported, and the
// reason names the function. Read from the catalog, with no list of names.
//   - table_to_xml(regclass, ...) reads a relation an argument names, so a view's
//     functions run; pg_input_is_valid(text, text) runs the input function (and a
//     domain's checks) of a type named in text; to_char(timestamptz, text) is a
//     wrong refusal of the safe kind.
//   - now(), date and time comparisons and timestamp arithmetic are accepted.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, reportOf, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

// pg_input_is_valid came with Postgres 16: before 16 its table is not made, and its case is skipped.
const NO_INPUT_IS_VALID = skipBefore(16, 'pg_input_is_valid');

const TYPED_INPUT = `
CREATE TABLE typed_input (id integer PRIMARY KEY, v text, kind text,
  CONSTRAINT typed_input_check CHECK (pg_catalog.pg_input_is_valid(v, kind)));
INSERT INTO typed_input VALUES (1, 'a', 'text');
`;

const SCHEMA = `
CREATE VIEW peek AS SELECT 1 AS one;
CREATE TABLE via_view (id integer PRIMARY KEY, v text,
  CONSTRAINT via_view_check CHECK (pg_catalog.table_to_xml('public.peek'::pg_catalog.regclass, true, false, '') IS NOT NULL));
INSERT INTO via_view VALUES (1, 'a');
${NO_INPUT_IS_VALID ? '' : TYPED_INPUT}
CREATE TABLE shown (id integer PRIMARY KEY, at timestamptz, v text,
  CONSTRAINT shown_check CHECK (pg_catalog.to_char(at, 'YYYY') <> ''));
INSERT INTO shown VALUES (1, '2026-01-01', 'a');
CREATE TABLE times (id integer PRIMARY KEY, d date, at timestamptz, v text,
  CONSTRAINT times_check CHECK (at <= pg_catalog.now() + interval '1 day' AND d < at AND d::timestamptz - at < interval '30 days'));
INSERT INTO times VALUES (1, '2026-01-01', '2026-01-02', 'a'), (2, '2026-01-01', '2026-01-02', 'a');
`;

const TABLES = ['via_view', ...(NO_INPUT_IS_VALID ? [] : ['typed_input']), 'shown', 'times'].map((t) => `public.${t}`);

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: TABLES });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function initSection(name: string): { status: string; text: string } {
  return reportOf(s.initOutput, name);
}

function propose(table: string, id = '1'): Promise<{ isError: boolean; text: string }> {
  return s.agent.raw('propose', { table, reason: 'Change v.', operations: [{ key: { id }, set: { v: 'b' } }] });
}

for (const [table, said, skip] of [
  ['public.via_view', /check constraint via_view_check runs pg_catalog\.table_to_xml\(regclass, boolean, boolean, text\), a built-in function marked stable/, false],
  ['public.typed_input', /check constraint typed_input_check runs pg_catalog\.pg_input_is_valid\(text, text\), a built-in function marked stable/, NO_INPUT_IS_VALID],
  ['public.shown', /check constraint shown_check runs pg_catalog\.to_char\(timestamp with time zone, text\), a built-in function marked stable/, false],
] as const) {
  test(`stable built-ins: ${table} is not supported at init, in describe and at propose, and the reason names the function`, { skip }, async () => {
    const result = await propose(table);
    assert.ok(result.isError, `${table} was proposed: ${result.text.slice(0, 300)}`);
    assert.match(result.text, said);
    assert.match(result.text, /not supported in this release/);
    const t = described.tables.find((x: { table: string }) => x.table === table);
    assert.equal(t.supported, false);
    assert.ok(t.reasons.some((r: string) => said.test(r)), JSON.stringify(t.reasons));
    assert.doesNotMatch(initSection(table).status, /update/, 'init does not list update among what the agent can propose');
    assert.match(initSection(table).text, said);
  });
}

test('stable built-ins: now(), date and time comparisons and timestamp arithmetic are accepted, and a change applies', async () => {
  const t = described.tables.find((x: { table: string }) => x.table === 'public.times');
  assert.equal(t.supported, true, JSON.stringify(t.reasons));
  const result = await propose('public.times');
  assert.ok(!result.isError, result.text);
  const proposal = JSON.parse(result.text);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, 'times'))[0]!.v, 'b');
});

test('stable built-ins: such a function added after the review stops the apply, and nothing is written', async () => {
  const result = await propose('public.times', '2');
  assert.ok(!result.isError, result.text);
  const proposal = JSON.parse(result.text);
  await s.db.query("ALTER TABLE times ADD CONSTRAINT times_shown CHECK (pg_catalog.to_char(at, 'YYYY') <> '')");
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.notEqual(status.status, 'applied');
    assert.match(status.status_reason, /pg_catalog\.to_char\(timestamp with time zone, text\)/);
    assert.equal((await rowsAsText(s.db, 'times'))[1]!.v, 'a');
  } finally {
    await s.db.query('ALTER TABLE times DROP CONSTRAINT times_shown');
  }
});
