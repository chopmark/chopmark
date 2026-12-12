// Section 10's driver rule, from outside. The prototype checked it at its own
// connection code; here it is checked on what any build returns: values of
// every type reach the agent as strings or null, in the type's own output text
// (design section 14), and every connection Chopmark opens (read, preview,
// apply) fixes the same session settings first.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE probe (id integer PRIMARY KEY, v text, settings text NOT NULL DEFAULT '');
INSERT INTO probe VALUES (1, 'x', '');
CREATE FUNCTION capture_settings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.settings := concat_ws('|', current_setting('TimeZone'), current_setting('DateStyle'), current_setting('IntervalStyle'),
    current_setting('bytea_output'), current_setting('extra_float_digits'), current_setting('lc_monetary'),
    current_setting('client_encoding'), current_setting('application_name'));
  RETURN NEW;
END $$;
CREATE TRIGGER capture_settings BEFORE UPDATE ON probe FOR EACH ROW EXECUTE FUNCTION capture_settings();
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.probe'],
    initArgs: ['--acknowledge-trigger', 'public.probe.capture_settings', '--automatic', 'public.probe.settings'],
  });
});

after(async () => {
  await s?.stop();
});

const VALUES = String.raw`
SELECT 1::int2, 2::int4, 9007199254740993::int8, 1.50::numeric, 0.1::float4, 0.1::float8, true, false,
       '2024-02-29'::date, '12:34:56.789'::time, '12:34:56+05:30'::timetz, '2024-02-29 12:34:56'::timestamp,
       '2024-02-29 12:34:56.123456+00'::timestamptz, '1 mon 2 days'::interval, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid,
       '\x00ff'::bytea, '{"a": 1}'::json, '{"a": 1}'::jsonb, '{1,2}'::int[], '{{1.5}}'::numeric[], '{t,f}'::bool[],
       '{"2024-01-01"}'::date[], '(1,2)'::point, '12.34'::money, '10.0.0.1/8'::inet, 'ab:cd:ef:01:02:03'::macaddr,
       '<a/>'::xml, 'a b'::tsvector, '[1,5)'::int4range, 42::oid, 'pg_class'::regclass, row(1, 'x'), null::int, ''::text,
       B'101'::bit(3), 'x'::char(3), 'name'::name, 'NaN'::float8, 'Infinity'::numeric, pg_current_xact_id_if_assigned()`;

test('driver rule: values of every type reach the agent as strings or null, exactly as Postgres sends them', async () => {
  const read = await s.agent.call('read', { sql: VALUES });
  const mine = await s.db.query({ text: VALUES, rowMode: 'array' });
  assert.equal(read.rows[0].length, mine.fields.length);
  read.rows[0].forEach((value: unknown, i: number) => {
    assert.ok(value === null || typeof value === 'string', `column ${i + 1} (${read.columns[i].type}) arrived as ${typeof value}`);
  });
  // The test's own connection takes the wire text unchanged: the two must agree cell for cell.
  assert.deepEqual(read.rows[0], mine.rows[0]);
  const [, , big, , , , yes, no] = read.rows[0];
  assert.deepEqual([big, yes, no, read.rows[0][15], read.rows[0][32], read.rows[0][33], read.rows[0][35], read.rows[0][36]], [
    '9007199254740993',
    't',
    'f',
    '\\x00ff',
    null,
    '',
    'x  ',
    'name',
  ]);
  // Parameters are text too: a value too precise for a JavaScript number survives a preview.
  const proposal = await s.agent.call('propose', { table: 'public.probe', reason: 'A long number as text.', operations: [{ key: { id: '1' }, set: { v: '9007199254740993.000000000000000001' } }] });
  assert.equal(proposal.rows[0].cells.find((c: { column: string }) => c.column === 'v').after, '9007199254740993.000000000000000001');
});

test('session settings: every connection Chopmark opens (read, preview and apply) fixes time zone, date and interval style, bytea, float digits, monetary locale and encoding', async () => {
  const settings = await s.agent.call('read', {
    sql: "SELECT current_setting('TimeZone'), current_setting('DateStyle'), current_setting('IntervalStyle'), current_setting('bytea_output'), current_setting('extra_float_digits'), current_setting('lc_monetary'), current_setting('client_encoding'), current_setting('application_name')",
  });
  assert.deepEqual(settings.rows[0], ['UTC', 'ISO, YMD', 'iso_8601', 'hex', '3', 'C', 'UTF8', 'chopmark read']);
  // A trigger records the settings of the connection that runs the update: the preview's, then apply's.
  const proposal = await s.agent.call('propose', { table: 'public.probe', reason: 'Record the settings.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const seen = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'settings');
  assert.equal(seen.after, 'UTC|ISO, YMD|iso_8601|hex|3|C|UTF8|chopmark preview');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const applied = await s.browser.changeJson(proposal.change_id);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.rows[0].changed.find((c: { column: string }) => c.column === 'settings').written, 'UTC|ISO, YMD|iso_8601|hex|3|C|UTF8|chopmark apply');
});
