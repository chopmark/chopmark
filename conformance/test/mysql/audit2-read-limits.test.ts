// Audit M4, findings M4-8 and M4-9 and section D: the functions a read may call are only those
// whose cost can be argued bounded.
//
// MySQL checks its time limit (MAX_EXECUTION_TIME) and KILL between rows, not inside one function
// call. So a call that can run long is not stopped by either. The auditor's two: JSON_SCHEMA_VALID
// with a chain of $ref takes time exponential in the chain (M4-8); ST_UNION of ST_BUFFERs ran on
// after the limit and after Chopmark's KILL (M4-9). Measured again by the builder on 26.10
// (engines/B3/R2/logs/stop-*.out), LIKE, LOCATE, INSTR, POSITION and SUBSTRING_INDEX on long
// text ran on after KILL too, and the JSON builders, aggregates and path wildcards took memory
// with no bound.
//
// Sixth round (ruling R3-1, the narrow read; addendum A1): no function is called at all but
// COUNT, MIN, MAX, SUM and AVG of one plain column, so every case of the fourth round's list is now
// refused before any connection, whatever its reason was. The per-function sentences ("a spatial
// function", "a regular expression", "a compression or encryption function"...) belonged to the
// removed allow list and are not pinned; each case now asserts the refusal before any connection
// with a positive anchor, and that a refusal naming a call names one the read holds. LIKE is part
// of the narrow read again: "starts with" with a pattern of up to 100 characters, "contains" and
// "ends with" with up to 16 characters besides the `%` (A1). Its stopping on a long value is
// proved live in round3-read-proof.test.ts (MY-R3-PROOF-13 to -16, -23 to -25). What stays runs:
// the aggregates, and a JSON column read whole.
//
// Bugs these catch: any of those reaching the server again; LIKE in its allowed forms refused;
// the JSON column or the aggregates refused or wrong.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { namesOnlyWhatItHolds, refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(40), j JSON) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'alpha,beta,gamma', '{"a": {"b": [1, 2, 3]}, "c": "x"}'), (2, 'delta', '[1, [2, [3]]]');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'] });
});

after(async () => {
  await s?.stop();
});

/** Refused before any connection (positive anchor in the reader's general log); a call it names is in the text. */
async function refusedBeforeTheServer(sql: string): Promise<void> {
  const refused = await refusedBeforeAnyConnection(s, sql, (token) => `SELECT id FROM t WHERE v = '${token}'`);
  namesOnlyWhatItHolds(sql, refused);
}

/** The auditor's M4-8 text: each definition refers twice to the next, against n nested arrays. */
function schemaChain(n: number): string {
  const defs: Record<string, unknown> = { [`d${n}`]: { type: 'integer' } };
  for (let i = 0; i < n; i++) defs[`d${i}`] = { anyOf: [{ items: { $ref: `#/definitions/d${i + 1}` } }, { items: { $ref: `#/definitions/d${i + 1}` } }] };
  return `SELECT JSON_SCHEMA_VALID('${JSON.stringify({ definitions: defs, $ref: '#/definitions/d0' })}', '${'['.repeat(n)}1${']'.repeat(n)}') AS a FROM t`;
}

// Fails when: a JSON schema function reaches the server.
test('M4-8: JSON_SCHEMA_VALID and JSON_SCHEMA_VALIDATION_REPORT are refused before the server, in every spelling', async () => {
  for (const sql of [schemaChain(12), "SELECT json_schema_valid ('{}', '1') AS a FROM t", "SELECT `JSON_SCHEMA_VALID`('{}', '1') AS a FROM t", "SELECT JSON_SCHEMA_VALIDATION_REPORT('{}', '1') AS a FROM t", "SELECT id FROM t WHERE JSON_SCHEMA_VALID('{}', j)"]) {
    await refusedBeforeTheServer(sql);
  }
});

// Fails when: a spatial function or constructor reaches the server.
test('M4-9: every spatial function and the geometry constructors are refused before the server; the auditor\'s ST_UNION of ST_BUFFERs first', async () => {
  for (const sql of [
    "SELECT ST_AREA(ST_UNION(ST_BUFFER(ST_GEOMFROMTEXT(CONCAT('MULTIPOINT(', '0 0,1 1,2 0,', '3 3)')), 0.5, ST_BUFFER_STRATEGY('point_circle', 64)), ST_BUFFER(ST_GEOMFROMTEXT('POINT(1 1)'), 2))) AS a FROM t",
    'SELECT ST_UNION(POINT(1, 1), POINT(1, 1)) AS y FROM t',
    'SELECT st_buffer (POINT(1, 1), 2) AS b FROM t',
    "SELECT ST_CONVEXHULL(ST_GEOMFROMTEXT('POINT(1 1)')) AS c FROM t",
    'SELECT MBRCONTAINS(POINT(1, 1), POINT(1, 1)) AS m FROM t',
    'SELECT POINT(1, 2) AS p FROM t',
    "SELECT id FROM t WHERE ST_AREA(ST_BUFFER(POINT(1, 1), 2)) > 0",
  ]) {
    await refusedBeforeTheServer(sql);
  }
});

// Fails when: a regular expression (function or operator) reaches the server.
test('section D: regular expressions (functions and the REGEXP and RLIKE operators) are refused before the server', async () => {
  for (const sql of ["SELECT REGEXP_LIKE(v, '(a+)+b') AS r FROM t", "SELECT REGEXP_REPLACE(v, 'a', 'b') AS r FROM t", "SELECT id FROM t WHERE v REGEXP '(a|aa)*c'", "SELECT id FROM t WHERE v NOT RLIKE 'x'"]) {
    await refusedBeforeTheServer(sql);
  }
});

// Fails when: LIKE in an allowed form is refused (R3-1, A1), or LOCATE, INSTR, POSITION or SUBSTRING_INDEX reaches the server.
test('section D: LIKE in the forms the narrow read takes runs with MySQL\'s answers; LOCATE, INSTR, POSITION, SUBSTRING_INDEX and REPLACE are refused before the server', async () => {
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM t WHERE v LIKE 'a%'" })).rows, [['1']]);
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM t WHERE v NOT LIKE '%a%' ORDER BY id" })).rows, []);
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM t WHERE v LIKE '%beta%'" })).rows, [['1']]);
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM t WHERE v LIKE '%ta'" })).rows, [['2']]);
  for (const sql of [
    "SELECT LOCATE('beta', v) AS p FROM t",
    "SELECT INSTR(v, 'beta') AS p FROM t",
    "SELECT POSITION('beta' IN v) AS p FROM t",
    "SELECT SUBSTRING_INDEX(v, ',', 2) AS p FROM t",
    "SELECT id FROM t WHERE LOCATE('beta', v) > 0",
    "SELECT REPLACE(v, ',', ';') AS r FROM t",
  ]) {
    await refusedBeforeTheServer(sql);
  }
});

// Fails when: a compression, encryption, amplifying, XPath or full-text call reaches the server.
test('section D: compression, encryption, the amplifiers, XPath and full-text search are refused before the server', async () => {
  for (const sql of [
    'SELECT LENGTH(UNCOMPRESS(COMPRESS(v))) AS a FROM t',
    "SELECT LENGTH(AES_ENCRYPT('x', 'k', RANDOM_BYTES(16), 'pbkdf2_hmac', 'salt', 65535)) AS a FROM t",
    'SELECT SHA2(v, 256) AS a FROM t',
    "SELECT LENGTH(REPEAT('x', 1000000000)) AS a FROM t",
    "SELECT LENGTH(LPAD('x', 67108863, 'y')) AS a FROM t",
    "SELECT RPAD(v, 9, 'y') AS a FROM t",
    'SELECT SPACE(9) AS a FROM t',
    "SELECT EXPORT_SET(5, 'Y', 'N', ',', 64) AS a FROM t",
    "SELECT WEIGHT_STRING('a' AS CHAR(1000)) AS a FROM t",
    "SELECT EXTRACTVALUE('<a>x</a>', '/a') AS z FROM t",
    "SELECT UPDATEXML('<a/>', '/a', '<b/>') AS w FROM t",
    "SELECT id FROM t WHERE MATCH (v) AGAINST ('x' IN BOOLEAN MODE)",
  ]) {
    await refusedBeforeTheServer(sql);
  }
});

// Fails when: a JSON builder, aggregate, path function or -> reaches the server, or the JSON column cannot be read whole.
test('section D: the JSON functions and -> and ->> are refused before the server; the JSON column read whole gives MySQL\'s text', async () => {
  for (const sql of [
    'SELECT LENGTH(JSON_ARRAY(v, v, v)) AS a FROM t',
    "SELECT JSON_OBJECT('k', v) AS a FROM t",
    'SELECT JSON_ARRAYAGG(v) AS a FROM t',
    'SELECT JSON_OBJECTAGG(id, v) AS a FROM t',
    "SELECT JSON_EXTRACT(j, '$**[0]') AS a FROM t",
    "SELECT JSON_SET(j, '$.c', 1) AS a FROM t",
    'SELECT JSON_MERGE_PRESERVE(j, j) AS a FROM t',
    "SELECT JSON_CONTAINS(j, '1') AS a FROM t",
    "SELECT JSON_SEARCH(j, 'all', 'x') AS a FROM t",
    "SELECT n FROM JSON_TABLE('[1, 2]', '$[*]' COLUMNS (n INT PATH '$')) AS jt",
    "SELECT JSON_VALUE(j, '$.c') AS a FROM t",
    "SELECT j->'$**[0]' AS a FROM t",
    "SELECT j->>'$.c' AS a FROM t",
    'SELECT JSON_VALID(j) AS ok FROM t',
    "SELECT id FROM t WHERE j->>'$.c' = 'x'",
  ]) {
    await refusedBeforeTheServer(sql);
  }
  const read = await s.agent.call('read', { sql: 'SELECT id, j FROM t ORDER BY id' });
  assert.deepEqual(read.rows, [
    ['1', '{"a": {"b": [1, 2, 3]}, "c": "x"}'],
    ['2', '[1, [2, [3]]]'],
  ]);
});

// Fails when: the aggregates of the narrow read are refused or wrong, or a function, a CTE or GROUP_CONCAT reaches the server.
test('what stays runs: COUNT, SUM, MIN, MAX and AVG with MySQL\'s answers; CAST, CONCAT, dates, math, GROUP_CONCAT and a recursive WITH are refused before the server', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT COUNT(*) AS c, SUM(id) AS s, MIN(v) AS lo, MAX(v) AS hi, AVG(id) AS a FROM t' });
  assert.deepEqual(read.rows, [['2', '3', 'alpha,beta,gamma', 'delta', '1.5000']]);
  await refusedBeforeTheServer(
    "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT COUNT(*) AS c, SUM(i) AS s, GROUP_CONCAT(CONCAT('x', i) ORDER BY i) AS g, CAST(MAX(i) AS CHAR) AS m, ABS(-2) AS a, DATE_FORMAT('2026-12-18', '%Y-%m') AS d, HEX(CRC32('a')) AS h FROM n",
  );
  await refusedBeforeTheServer('SELECT GROUP_CONCAT(v) AS g FROM t');
  await refusedBeforeTheServer('SELECT CAST(id AS CHAR) AS k FROM t');
});
