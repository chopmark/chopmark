// Honest reads of tables with row-level security (rulings R-RLS-13a to R-RLS-13e). Chopmark's reader
// does not bypass row-level security, so a read of such a table returns only the rows its policies show,
// which can be none. describe and read must say so, or an agent takes "no rows" for "the table is empty".
//
//   - describe: the table's entry carries `note`. The reasons stay as they are, because propose's refusal
//     and init's report repeat them, and a filtered read is not a reason a change is refused.
//   - read: the answer's one `note` keeps the sentence it has today, and the sentences on row-level
//     security follow it. No field is added.
//
// How Chopmark finds the tables a statement uses is not pinned here, only what it says of them.
// The cases, PG-RLS-01 to PG-RLS-26, are listed in mysql/TESTCASES.md ("Reads of tables with
// row-level security").

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test, type TestContext } from 'node:test';
import { skipBefore } from './helpers/cluster.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE SCHEMA other;
CREATE TABLE plain (id integer PRIMARY KEY, v text);
INSERT INTO plain VALUES (1, 'a'), (2, 'b');
CREATE TABLE no_policy (id integer PRIMARY KEY, v text);
INSERT INTO no_policy VALUES (1, 'x'), (2, 'y');
ALTER TABLE no_policy ENABLE ROW LEVEL SECURITY;
CREATE TABLE all_shown (id integer PRIMARY KEY, v text);
INSERT INTO all_shown VALUES (1, 'x'), (2, 'y');
ALTER TABLE all_shown ENABLE ROW LEVEL SECURITY;
CREATE TABLE some_shown (id integer PRIMARY KEY, v text);
INSERT INTO some_shown VALUES (1, 'x'), (2, 'y'), (3, 'z');
ALTER TABLE some_shown ENABLE ROW LEVEL SECURITY;
CREATE TABLE strict_rows (id integer PRIMARY KEY, v text);
INSERT INTO strict_rows VALUES (1, 'x');
ALTER TABLE strict_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE strict_rows FORCE ROW LEVEL SECURITY;
CREATE TABLE "Mixed Case" (id integer PRIMARY KEY, v text);
INSERT INTO "Mixed Case" VALUES (1, 'x');
ALTER TABLE "Mixed Case" ENABLE ROW LEVEL SECURITY;
CREATE TABLE ledger (id integer PRIMARY KEY, v text);
INSERT INTO ledger VALUES (1, 'open');
CREATE TABLE other.ledger (id integer PRIMARY KEY, v text);
INSERT INTO other.ledger VALUES (1, 'x');
ALTER TABLE other.ledger ENABLE ROW LEVEL SECURITY;
CREATE TABLE toggled (id integer PRIMARY KEY, v text);
INSERT INTO toggled VALUES (1, 'x');
CREATE TABLE unchosen (id integer PRIMARY KEY, v text);
ALTER TABLE unchosen ENABLE ROW LEVEL SECURITY;
CREATE VIEW through_view AS SELECT id, v FROM no_policy;
CREATE FUNCTION count_inside() RETURNS bigint LANGUAGE plpgsql AS $$ BEGIN RETURN (SELECT pg_catalog.count(*) FROM public.no_policy); END $$;
`;

/** As describe shows them. */
const TABLES = [
  'public.plain',
  'public.no_policy',
  'public.all_shown',
  'public.some_shown',
  'public.strict_rows',
  'public."Mixed Case"',
  'public.ledger',
  'other.ledger',
  'public.toggled',
  'public.through_view',
];

/** The chosen tables with row-level security, as describe shows their names. */
const SECURED = ['public.no_policy', 'public.all_shown', 'public.some_shown', 'public.strict_rows', 'public."Mixed Case"', 'other.ledger'];
/** Every name a note could hold. No name is a part of another. */
const NAMES = [...TABLES, 'public.unchosen'];

/** The note of a read that is not cut, today. */
const ORDINARY = 'Cells are Postgres text; null is a missing value, distinct from empty text.';
const CUT = 'Only the first 1000 rows are shown (limits: 1000 rows, 1048576 bytes). Narrow the query.';
const REASON = 'row-level security is enabled on it';

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    // init takes the exact name, without quotes.
    tables: TABLES.map((name) => name.replaceAll('"', '')),
    logStatements: true,
    // Every read asks first what the roles can reach, so each control also shows that those
    // questions put no table in the note.
    serveEnv: { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '1' },
  });
  // The reader's role exists only after init.
  await s.db.query('CREATE POLICY everything ON all_shown FOR SELECT TO chopmark_reader USING (true)');
  await s.db.query('CREATE POLICY one_row ON some_shown FOR SELECT TO chopmark_reader USING (id = 2)');
});

after(async () => {
  await s?.stop();
});

const read = (sql: string): Promise<any> => s.agent.call('read', { sql });

async function described(name: string): Promise<any> {
  const entry = (await s.agent.call('describe', {})).tables.find((t: any) => t.table === name);
  assert.ok(entry, `describe does not list ${name}`);
  return entry;
}

/** What a text on filtered reads must say, and what it must never suggest. */
function saysFiltered(text: string): void {
  assert.match(text, /row-level security/i, 'it names row-level security');
  assert.match(text, /polic(y|ies)/i, 'it says the policies decide which rows are shown');
  assert.match(text, /does not mean[^.]*\bempty\b/i, 'it says that no rows does not mean an empty table');
  assert.match(text, /\bcount/i, 'it says what a count counts');
  assert.doesNotMatch(text, /bypass|disable|turn(ed|ing)? off|\b(ALTER|CREATE|DROP|GRANT)\b|superuser|\binit\b/i, 'it suggests no way round');
}

function named(text: string): string[] {
  return NAMES.filter((name) => text.includes(name)).sort();
}

/**
 * The read's note: today's sentence first, then the sentences on row-level security, naming exactly
 * `used`. With `mayNotKnow`, the broader note of R-RLS-13b is right too: it says Chopmark could not
 * tell, and names every table with row-level security that the reader can select from, and no other.
 */
function assertNote(answer: any, used: string[], { first = ORDINARY, mayNotKnow = false } = {}): void {
  assert.deepEqual(Object.keys(answer).sort(), ['columns', 'note', 'rowCount', 'rows', 'truncated'], 'no field is added');
  assert.ok(answer.note.startsWith(first), `the note begins as today: ${answer.note}`);
  const added = answer.note.slice(first.length);
  assert.notEqual(added, '', `the note says nothing of row-level security: ${answer.note}`);
  saysFiltered(added);
  const broad = /could not tell/i.test(added);
  if (!mayNotKnow) assert.ok(!broad, `Chopmark can tell which tables this statement uses: ${added}`);
  assert.deepEqual(named(added), [...(broad ? SECURED : used)].sort(), added);
}

/** Exactly today's answer. */
function assertOrdinary(answer: any, rows: (string | null)[][]): void {
  assert.deepEqual(answer.rows, rows);
  assert.deepEqual(Object.keys(answer).sort(), ['columns', 'note', 'rowCount', 'rows', 'truncated']);
  assert.equal(answer.note, ORDINARY);
  assert.equal(answer.truncated, false);
  assert.equal(answer.rowCount, rows.length);
}

interface Case {
  id: string;
  what: string;
  sql: string;
  rows: (string | null)[][];
  used: string[];
  mayNotKnow?: boolean;
}

const NOTED: Case[] = [
  { id: 'PG-RLS-01', what: 'a table with no policy', sql: 'SELECT id, v FROM public.no_policy', rows: [], used: ['public.no_policy'] },
  { id: 'PG-RLS-02', what: 'a count of a table with no policy', sql: 'SELECT count(*) FROM public.no_policy', rows: [['0']], used: ['public.no_policy'] },
  { id: 'PG-RLS-03', what: 'a policy that shows the reader every row', sql: 'SELECT id FROM public.all_shown ORDER BY id', rows: [['1'], ['2']], used: ['public.all_shown'] },
  { id: 'PG-RLS-04', what: 'a policy that shows the reader some rows', sql: 'SELECT id FROM public.some_shown', rows: [['2']], used: ['public.some_shown'] },
  { id: 'PG-RLS-05', what: 'a table with FORCE ROW LEVEL SECURITY too', sql: 'SELECT id FROM public.strict_rows', rows: [], used: ['public.strict_rows'] },
  // The view reads as its owner, who owns the table too, so here every row is shown.
  { id: 'PG-RLS-06', what: 'the table reached through a view', sql: 'SELECT id FROM public.through_view ORDER BY id', rows: [['1'], ['2']], used: ['public.no_policy'] },
  {
    id: 'PG-RLS-08',
    what: 'a join with a plain table',
    sql: 'SELECT p.id, s.v FROM public.plain p LEFT JOIN public.some_shown s ON s.id = p.id ORDER BY p.id',
    rows: [
      ['1', null],
      ['2', 'y'],
    ],
    used: ['public.some_shown'],
  },
  { id: 'PG-RLS-09', what: 'a subquery', sql: 'SELECT id FROM public.plain WHERE id NOT IN (SELECT id FROM public.no_policy) ORDER BY id', rows: [['1'], ['2']], used: ['public.no_policy'] },
  { id: 'PG-RLS-10', what: 'a CTE', sql: 'WITH c AS (SELECT id FROM public.no_policy) SELECT count(*) FROM c', rows: [['0']], used: ['public.no_policy'] },
  { id: 'PG-RLS-11', what: 'a quoted name in mixed case', sql: 'SELECT id FROM public."Mixed Case"', rows: [], used: ['public."Mixed Case"'] },
  { id: 'PG-RLS-12', what: 'a table of another schema, with a plain table of the same name in public', sql: 'SELECT id FROM other.ledger', rows: [], used: ['other.ledger'] },
  {
    id: 'PG-RLS-13',
    what: 'two such tables',
    sql: 'SELECT (SELECT count(*) FROM public.no_policy), (SELECT count(*) FROM public.some_shown)',
    rows: [['0', '1']],
    used: ['public.no_policy', 'public.some_shown'],
  },
  { id: 'PG-RLS-14', what: 'a condition that is never true, so that the plan leaves the table out', sql: 'SELECT id FROM public.all_shown WHERE false', rows: [], used: ['public.all_shown'] },
  { id: 'PG-RLS-15', what: 'a function that reads the table', sql: 'SELECT public.count_inside()', rows: [['0']], used: ['public.no_policy'], mayNotKnow: true },
];

for (const { id, what, sql, rows, used, mayNotKnow } of NOTED) {
  test(`${id}: ${what}: the read's note names ${used.join(' and ')} and says that rows may be hidden`, async () => {
    const answer = await read(sql);
    assert.deepEqual(answer.rows, rows, 'the rows are the ones Postgres shows the reader');
    assertNote(answer, used, { mayNotKnow });
  });
}

test('PG-RLS-07: a view that reads as its caller: the note names the table under it', { skip: skipBefore(15, 'security_invoker') }, async () => {
  await s.db.query('ALTER VIEW through_view SET (security_invoker = true)');
  try {
    const answer = await read('SELECT id FROM public.through_view');
    assert.deepEqual(answer.rows, []);
    assertNote(answer, ['public.no_policy']);
  } finally {
    await s.db.query('ALTER VIEW through_view RESET (security_invoker)');
  }
});

test('PG-RLS-16: a read cut at the row limit keeps its first sentence, and the note on hidden rows follows', async () => {
  const answer = await read('SELECT a.id FROM public.all_shown a, generate_series(1, 600)');
  assert.equal(answer.truncated, true);
  assert.equal(answer.rows.length, 1000);
  assertNote(answer, ['public.all_shown'], { first: CUT });
});

test('PG-RLS-17: row-level security turned on, and off again, while serve runs: read and describe follow without a restart', async () => {
  const sql = 'SELECT id FROM public.toggled';
  const plain = await described('public.toggled');
  assert.ok(!('note' in plain), 'no note while row-level security is off');
  assertOrdinary(await read(sql), [['1']]);
  await s.db.query('ALTER TABLE toggled ENABLE ROW LEVEL SECURITY');
  try {
    const answer = await read(sql);
    assert.deepEqual(answer.rows, []);
    assertNote(answer, ['public.toggled']);
    const now = await described('public.toggled');
    assert.deepEqual(now.reasons, [REASON]);
    saysFiltered(now.note ?? '');
  } finally {
    await s.db.query('ALTER TABLE toggled DISABLE ROW LEVEL SECURITY');
  }
  assertOrdinary(await read(sql), [['1']]);
  assert.deepEqual(await described('public.toggled'), plain, 'describe is as it was');
});

test('PG-RLS-18: describe says in the note of each table with row-level security that reads of it are filtered', async () => {
  for (const name of SECURED) {
    const entry = await described(name);
    assert.equal(entry.supported, false);
    assert.deepEqual(entry.reasons, [REASON], 'why it cannot be changed stays as it is');
    assert.equal(typeof entry.note, 'string', `${name} has no note`);
    saysFiltered(entry.note);
    assert.match(entry.note, /\bread\b/, 'it names the tool');
  }
});

test('PG-RLS-19 (control): describe of a table without row-level security has the fields it has today', async () => {
  for (const name of ['public.plain', 'public.ledger']) {
    const entry = await described(name);
    assert.equal(entry.supported, true);
    assert.deepEqual(Object.keys(entry).sort(), ['actions', 'columns', 'extensions', 'primary_key', 'reasons', 'supported', 'table']);
    assert.doesNotMatch(JSON.stringify(entry), /row-level security|polic(y|ies)/i);
  }
});

test('PG-RLS-20 (control): reads that use no table with row-level security answer as today', async (t: TestContext) => {
  for (const [what, sql, rows] of [
    ['a plain table', 'SELECT id FROM public.plain ORDER BY id', [['1'], ['2']]],
    ['no table', 'SELECT 1', [['1']]],
    ['a plain table whose name another schema gives to a secured one', 'SELECT v FROM public.ledger', [['open']]],
    ['the name in a string and in a comment', "SELECT 'public.no_policy' /* public.no_policy */ FROM public.plain WHERE id = 1 -- public.no_policy", [['public.no_policy']]],
    ['a CTE with the name of a secured table', 'WITH no_policy AS (SELECT 7 AS id) SELECT id FROM no_policy', [['7']]],
    ['a column alias with the name', 'SELECT id AS no_policy FROM public.plain WHERE id = 1', [['1']]],
    ['the catalogs', "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.no_policy'::regclass", [['t']]],
  ] as [string, string, string[][]][]) {
    await t.test(what, async () => assertOrdinary(await read(sql), rows));
  }
});

test('PG-RLS-21 (control): a read of plain rows cut at the row limit has the note it has today', async () => {
  const answer = await read('SELECT p.id FROM public.plain p, generate_series(1, 600)');
  assert.equal(answer.truncated, true);
  assert.equal(answer.rows.length, 1000);
  assert.equal(answer.note, CUT);
});

test('PG-RLS-22 (control): FORCE ROW LEVEL SECURITY without ENABLE hides nothing, so the read has no such note', async () => {
  await s.db.query('ALTER TABLE toggled FORCE ROW LEVEL SECURITY');
  try {
    assertOrdinary(await read('SELECT id FROM public.toggled'), [['1']]);
  } finally {
    await s.db.query('ALTER TABLE toggled NO FORCE ROW LEVEL SECURITY');
  }
});

test('PG-RLS-23 (control): a read that fails says what it says today', async () => {
  for (const [sql, said] of [
    ['SELECT id FROM public.unchosen', 'The database refused the query: permission denied for table unchosen (SQLSTATE 42501).'],
    ['SELECT 1 / (id - id) FROM public.all_shown', 'The query failed: division by zero (SQLSTATE 22012)'],
    ['SELECT pg_sleep(30) FROM public.all_shown', 'The query failed: canceling statement due to statement timeout (SQLSTATE 57014)'],
  ] as const) {
    assert.equal(await s.agent.refusal('read', { sql }), said);
  }
});

test('PG-RLS-24 (control): propose refuses such a table with the words it has today', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.no_policy', reason: 'Try.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
  assert.equal(refusal, `Table public.no_policy is not supported: ${REASON}.`);
});

/** What the server logged after the read's own statement, without its FETCHes, time limits and savepoints. */
async function questions(work: () => Promise<unknown>): Promise<string[]> {
  const from = readFileSync(s.cluster.logFile, 'utf8').length;
  await work();
  const logged = readFileSync(s.cluster.logFile, 'utf8').slice(from);
  const all = [...logged.matchAll(/LOG: {2}(?:statement|execute [^:]*): (.*)/g)].map((m) => m[1]!);
  const start = all.findIndex((q) => q.startsWith('DECLARE chopmark_read'));
  assert.ok(start >= 0, `no read in the log: ${JSON.stringify(all)}`);
  return all.slice(start + 1).filter((q) => !/^(FETCH|SET LOCAL|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(q));
}

test('PG-RLS-25 (control): a read asks the database at most one question more than today, whatever it uses', async (t) => {
  const TODAY = 2; // the names of the columns' types, and whether a setting changed
  for (const sql of ['SELECT id FROM public.plain', 'SELECT id FROM public.no_policy', 'SELECT a.id FROM public.no_policy a, public.all_shown b, public.some_shown c']) {
    const asked = await questions(() => read(sql));
    t.diagnostic(`${sql}: ${asked.length} questions after the statement: ${JSON.stringify(asked.map((q) => q.slice(0, 80)))}`);
    assert.ok(asked.length <= TODAY + 1, `${asked.length} questions: ${JSON.stringify(asked)}`);
  }
});

test('PG-RLS-26: when the database does not say which tables are locked, the read still returns its rows, with a note', async () => {
  // Only a way that asks pg_locks fails here, and then the broader note is right. Another way of
  // finding the tables still names the one the statement uses.
  await s.db.query('REVOKE SELECT ON pg_catalog.pg_locks FROM PUBLIC; REVOKE EXECUTE ON FUNCTION pg_catalog.pg_lock_status() FROM PUBLIC');
  try {
    const answer = await read('SELECT id FROM public.all_shown ORDER BY id');
    assert.deepEqual(answer.rows, [['1'], ['2']]);
    assertNote(answer, ['public.all_shown'], { mayNotKnow: true });
  } finally {
    await s.db.query('GRANT SELECT ON pg_catalog.pg_locks TO PUBLIC; GRANT EXECUTE ON FUNCTION pg_catalog.pg_lock_status() TO PUBLIC');
  }
});
