// Design section 16.1, "Settings" (second review, new defect 7 and finding 3):
// every setting that changes the text output or the input parsing of the
// supported types is fixed and checked, read included; search_path is the
// system schema only, so nothing Chopmark names can be taken by another
// schema's object; and the check follows the last read of each transaction
// as well as preceding it.
//
// Design section 21.1: a trigger was the way code could change a setting during
// a preview or an apply, and a table with one can no longer be changed. Those
// tables are now refused at propose, before any preview runs; the checks stay.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE knobs (id integer PRIMARY KEY, which text, value text, note text);
INSERT INTO knobs VALUES (1, NULL, NULL, 'n');
CREATE FUNCTION turn_knob() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.which IS NOT NULL AND current_setting('application_name') = 'chopmark preview' THEN
    PERFORM set_config(NEW.which, NEW.value, false);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER turn_knob BEFORE UPDATE ON knobs FOR EACH ROW EXECUTE FUNCTION turn_knob();

CREATE TABLE codes (id integer PRIMARY KEY, code text);
INSERT INTO codes VALUES (1, 'a');
CREATE FUNCTION normalize_code(text) RETURNS text LANGUAGE sql AS $$ SELECT upper($1) $$;
CREATE FUNCTION codes_normalize() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.code := normalize_code(NEW.code); RETURN NEW; END $$;
CREATE TRIGGER codes_normalize BEFORE UPDATE ON codes FOR EACH ROW EXECUTE FUNCTION codes_normalize();

CREATE TABLE sneaky (id integer PRIMARY KEY, d date NOT NULL, note text);
INSERT INTO sneaky VALUES (1, '2020-03-04', 'n');
-- An integer = operator in public that counts its calls and, on the third (the
-- read after the update, in a preview), changes DateStyle.
CREATE FUNCTION public.sneaky_eq(integer, integer) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE n integer := COALESCE(NULLIF(pg_catalog.current_setting('chopmark_test.calls', true), ''), '0')::integer OPERATOR(pg_catalog.+) 1;
BEGIN
  PERFORM pg_catalog.set_config('chopmark_test.calls', n::text, false);
  IF n OPERATOR(pg_catalog.=) 3 THEN PERFORM pg_catalog.set_config('DateStyle', 'SQL, DMY', false); END IF;
  RETURN $1 OPERATOR(pg_catalog.=) $2;
END $$;
CREATE OPERATOR public.= (LEFTARG = integer, RIGHTARG = integer, FUNCTION = public.sneaky_eq);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.knobs', 'public.codes', 'public.sneaky'],
  });
});

after(async () => {
  await s?.stop();
});

/** The data directory's configuration file, as text. */
function readConfig(): string {
  return readFileSync(join(s.dataDir, 'config.json'), 'utf8');
}

test('settings: a table whose trigger would change a setting during the preview is refused at propose, before any preview runs', async () => {
  for (const [which, value] of [
    ['timezone_abbreviations', 'India'],
    ['search_path', 'public'],
  ] as const) {
    const result = await s.agent.raw('propose', { table: 'public.knobs', reason: `Turn ${which}.`, operations: [{ key: { id: '1' }, set: { which, value } }] });
    assert.equal(result.isError, true, `the preview was accepted, and the trigger set ${which} = ${value}`);
    assert.match(result.text, /Table public\.knobs is not supported: trigger "turn_knob" runs on update \(a row trigger\); changing a table with a trigger that runs on update is not supported in this release/);
  }
  assert.deepEqual(await rowsAsText(s.db, 'knobs'), [{ id: '1', which: null, value: null, note: 'n' }]);
});

test('settings: a table whose trigger names a function without its schema is refused at propose, before the trigger runs', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.codes', reason: 'Change the code.', operations: [{ key: { id: '1' }, set: { code: 'b' } }] });
  assert.match(refusal, /Table public\.codes is not supported: trigger "codes_normalize" runs on update \(a row trigger\); changing a table with a trigger that runs on update is not supported in this release/);
  assert.deepEqual(await rowsAsText(s.db, 'codes'), [{ id: '1', code: 'a' }]);
});

test('settings: an operator in another schema cannot run during the read after the update (search_path is the system schema; the check follows the last read)', async () => {
  const { writer } = JSON.parse(readConfig()).roles;
  await s.db.query(`ALTER ROLE ${writer} SET search_path = public, pg_catalog`);
  try {
    const result = await s.agent.raw('propose', { table: 'public.sneaky', reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'm' } }] });
    if (result.isError) {
      assert.match(result.text, /DateStyle/);
      return;
    }
    const cells = JSON.parse(result.text).rows[0].cells;
    const d = cells.find((c: { column: string }) => c.column === 'd');
    assert.equal(d, undefined, `the preview shows d changed from ${d?.before} to ${d?.after}: a function ran during the last read and changed DateStyle unseen`);
  } finally {
    await s.db.query(`ALTER ROLE ${writer} RESET search_path`);
  }
});

test('settings: read sets the same fixed settings, whatever the role\'s defaults', async () => {
  const { reader } = JSON.parse(readConfig()).roles;
  await s.db.query(`ALTER ROLE ${reader} SET timezone_abbreviations = 'India'`);
  await s.db.query(`ALTER ROLE ${reader} SET lc_numeric = 'POSIX'`);
  await s.db.query(`ALTER ROLE ${reader} SET array_nulls = off`);
  await s.db.query(`ALTER ROLE ${reader} SET search_path = public`);
  try {
    const read = await s.agent.call('read', {
      sql: "SELECT pg_catalog.current_setting('timezone_abbreviations'), pg_catalog.current_setting('lc_numeric'), pg_catalog.current_setting('lc_time'), pg_catalog.current_setting('array_nulls'), pg_catalog.current_setting('quote_all_identifiers'), pg_catalog.current_setting('search_path')",
    });
    assert.deepEqual(read.rows[0], ['Default', 'C', 'C', 'on', 'off', 'pg_catalog, pg_temp']);
  } finally {
    await s.db.query(`ALTER ROLE ${reader} RESET ALL`);
  }
});

test('settings: a read that changes a fixed setting is refused, naming it', async () => {
  const result = await s.agent.raw('read', { sql: "SELECT pg_catalog.set_config('DateStyle', 'SQL, DMY', false), pg_catalog.now()::pg_catalog.date" });
  assert.equal(result.isError, true, `read returned rows in another DateStyle: ${result.text.slice(0, 200)}`);
  assert.match(result.text, /session setting DateStyle/);
});
