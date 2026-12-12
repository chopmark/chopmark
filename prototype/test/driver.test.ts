// Section 10, the driver rule, at the connection itself. This file is an
// "inside" test: it imports Chopmark's connection code. Every type parser of the
// driver is replaced by the identity function, so every value of every type
// arrives as a string or null. The outside tests check the same rule on every
// output (see exact-values.test.ts).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closeQuietly, openConnection, SESSION_SETTINGS } from '../src/db.js';
import { createAppDatabase, startCluster, type Cluster } from './helpers/cluster.js';

let cluster: Cluster;
let url: string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', 'SELECT 1');
});

after(() => {
  cluster?.stop();
});

const VALUES = `
SELECT 1::int2, 2::int4, 9007199254740993::int8, 1.50::numeric, 0.1::float4, 0.1::float8, true, false,
       '2024-02-29'::date, '12:34:56.789'::time, '12:34:56+05:30'::timetz, '2024-02-29 12:34:56'::timestamp,
       '2024-02-29 12:34:56.123456+00'::timestamptz, '1 mon 2 days'::interval, 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid,
       '\\x00ff'::bytea, '{"a": 1}'::json, '{"a": 1}'::jsonb, '{1,2}'::int[], '{{1.5}}'::numeric[], '{t,f}'::bool[],
       '{"2024-01-01"}'::date[], '(1,2)'::point, '12.34'::money, '10.0.0.1/8'::inet, 'ab:cd:ef:01:02:03'::macaddr,
       '<a/>'::xml, 'a b'::tsvector, '[1,5)'::int4range, 42::oid, 'pg_class'::regclass, row(1, 'x'), null::int, ''::text,
       B'101'::bit(3), 'x'::char(3), 'name'::name, 'NaN'::float8, 'Infinity'::numeric, pg_current_xact_id()
`;

test('driver rule: every type parser is the identity; values of every type arrive as strings or null', async () => {
  const client = await openConnection(url, { purpose: 'driver test' });
  try {
    const result = await client.query({ text: VALUES, rowMode: 'array' });
    const row = result.rows[0] as unknown[];
    assert.equal(row.length, result.fields.length);
    row.forEach((value, i) => {
      assert.ok(value === null || typeof value === 'string', `column ${i + 1} (type oid ${result.fields[i]!.dataTypeID}) arrived as ${typeof value}: ${String(value)}`);
    });
    assert.equal(row[2], '9007199254740993');
    assert.equal(row[6], 't');
    assert.equal(row[15], '\\x00ff');
    assert.equal(row[32], null);
    assert.equal(row[33], '');
    // Parameters with a result type are text too.
    const param = await client.query({ text: 'SELECT $1::int8 + 1, $2::jsonb', values: ['9007199254740993', '{"n": 1e2}'], rowMode: 'array' });
    assert.deepEqual(param.rows[0], ['9007199254740994', '{"n": 100}']);
  } finally {
    await closeQuietly(client);
  }
});

test('session settings: every connection Chopmark opens fixes time zone, date and interval style, bytea, float digits, monetary locale and encoding', async () => {
  const client = await openConnection(url, { purpose: 'settings test' });
  try {
    for (const [name, value] of SESSION_SETTINGS) {
      const shown = (await client.query({ text: `SELECT current_setting($1)`, values: [name], rowMode: 'array' })).rows[0][0];
      assert.equal(shown, value === 'ISO, YMD' ? 'ISO, YMD' : value, name);
    }
  } finally {
    await closeQuietly(client);
  }
});
