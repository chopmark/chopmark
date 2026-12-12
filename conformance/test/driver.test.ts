// Section 10's driver rule, from outside. The prototype checked it at its own
// connection code; here it is checked on what any build returns: values of
// every type reach the agent as strings or null, in the type's own output text
// (design section 14), and every connection Chopmark opens (read, preview,
// apply) fixes the same session settings first.
//
// The preview's and apply's settings are seen in the texts they produce: with
// the database's own defaults set to another time zone and other date, interval
// and bytea styles, a connection that did not fix its settings would show other
// texts in the preview, and read back other texts at apply. (Until design
// section 21 a trigger recorded the settings; a table with one can no longer be
// changed.)

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { changeFiles, PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = String.raw`
CREATE TABLE probe (id integer PRIMARY KEY, v text, at timestamptz, span interval, day date, bytes bytea);
INSERT INTO probe VALUES (1, 'x', '2026-01-01 00:00:00+00', '1 day', '2026-01-01', '\x00'), (2, 'x', NULL, NULL, NULL, NULL);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.probe'], serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' } });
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
  // New connections to this database now start in another time zone and other styles.
  for (const sql of ["SET TimeZone = 'Asia/Kolkata'", "SET DateStyle = 'SQL, DMY'", "SET IntervalStyle = 'postgres_verbose'", "SET bytea_output = 'escape'"]) {
    await s.db.query(`ALTER DATABASE app ${sql}`);
  }
  try {
    // The preview's texts: a time without a zone is read in UTC and every value is written in the fixed styles.
    const proposal = await s.agent.call('propose', {
      table: 'public.probe',
      reason: 'Texts that depend on the settings.',
      operations: [{ key: { id: '1' }, set: { at: '2026-03-04 05:06:07', span: 'P1DT2H', day: '2026-03-04', bytes: '\\x01ff' } }],
    });
    const after = (column: string) => proposal.rows[0].cells.find((c: { column: string }) => c.column === column).after;
    assert.deepEqual(['at', 'span', 'day', 'bytes'].map(after), ['2026-03-04 05:06:07+00', 'P1DT2H', '2026-03-04', '\\x01ff']);
    // Apply reads the rows back and compares every text byte for byte with the preview's:
    // a connection in other settings would read other texts and write nothing.
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const applied = await s.browser.changeJson(proposal.change_id);
    assert.equal(applied.status, 'applied', applied.status_reason);
    const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
    assert.deepEqual(record.appliedRows, [['1', 'x', '2026-03-04 05:06:07+00', 'P1DT2H', '2026-03-04', '\\x01ff']]);
    // And each names its session, as pg_stat_activity shows while it waits for a row the test holds.
    for (const purpose of ['preview', 'apply'] as const) {
      // For apply, a change to row 2 is proposed first, while nothing holds the row.
      const pending =
        purpose === 'apply'
          ? (await s.agent.call('propose', { table: 'public.probe', reason: 'Name the session.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] })).change_id
          : '';
      const watcher = await s.cluster.connect('app');
      try {
        await s.db.query('BEGIN');
        await s.db.query('SELECT * FROM probe WHERE id = 2 FOR UPDATE');
        const started =
          purpose === 'preview'
            ? s.agent.call('propose', { table: 'public.probe', reason: 'Name the session.', operations: [{ key: { id: '2' }, set: { v: 'y' } }] })
            : s.browser.decide(pending, 'approve', PASSPHRASE);
        await waitFor(`the ${purpose} to wait on the row`, async () => {
          const r = await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = $1", [`chopmark ${purpose}`]);
          return r.rows[0].n === '1';
        });
        await s.db.query('COMMIT');
        await started;
        if (pending) assert.equal((await s.agent.call('status', { change_id: pending })).status, 'applied');
      } finally {
        await s.db.query('ROLLBACK').catch(() => {});
        await watcher.end();
      }
    }
  } finally {
    await s.db.query('ALTER DATABASE app RESET ALL');
  }
});
