// Rulings R6-NAME-CHECK-1 to -4: the first check of read, which refuses a statement by a name in it.
//
// The check blanked comments and strings before it looked, and did not know every form Postgres has:
// after an E'\'' string, a nested comment, a $$'$$ string or a quoted name that holds a quote mark,
// the rest of the statement counted as a string, and the call in it went to the server. Seen on
// Postgres 15 to 18: the message was in the write-ahead log. The advisory locks' check had the same
// gap, and a read could end or cancel another session of its own role.
//
// Wanted: the whole text is looked at, with nothing blanked, in any letter case. A read that only
// mentions a name, in a string or a comment, is refused too: that is accepted. It stays a first
// check: a name put together while the statement runs is not in its text.
//
//   READ-R6-01  each form that hid the call: refused, and no message is sent;
//   READ-R6-02  the name in a string or a comment only: refused;
//   READ-R6-03  the name as a U&"..." identifier with escapes, with and without UESCAPE;
//   READ-R6-04  the advisory locks in the same forms;
//   READ-R6-05  pg_terminate_backend and pg_cancel_backend, in each form: refused, and the other
//               session lives;
//   READ-R6-06  (control) a known limit: a name joined from two strings inside query_to_xml passes
//               the check. With the right taken from everyone, Postgres refuses it;
//   READ-R6-07  (control) ordinary reads in all of these forms work.
//
// EMIT-L8-01 in logical-message.test.ts has the plain ways to write the call.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const EMIT = 'pg_logical_emit_message';
const READER = 'chopmark_reader';
let s: Scenario;

before(async () => {
  s = await startScenario({ schema: "CREATE TABLE accounts (id integer PRIMARY KEY, owner text NOT NULL); INSERT INTO accounts VALUES (1, 'one'), (2, 'two');", tables: ['public.accounts'] });
});

after(async () => {
  await s?.stop();
});

const said = async (sql: string): Promise<string> => JSON.stringify(await s.agent.raw('read', { sql }));

/** The call `call`, a SQL expression, in each form that hid what stands after it. */
const hidden = (call: string): [string, string][] => [
  ["after an E'' string that ends in an escaped quote mark", `SELECT E'\\'' AS a, (${call})::text AS b, 'x' AS c`],
  ['after a nested comment', `SELECT 1 /* /* */ ' */ , (${call})::text`],
  ['after a dollar-quoted string that holds a quote mark', `SELECT $$'$$, (${call})::text`],
  ['after a tagged dollar-quoted string', `SELECT $a$ ' $$ $a$, (${call})::text`],
  ['after a quoted name that holds a quote mark', `SELECT 1 AS "'", (${call})::text`],
  ['after a quoted name that holds the start of a comment', `SELECT 1 AS "/*", (${call})::text`],
];

/** What is wrong with read's answer to a statement that names `name`. */
function notRefused(what: string, answer: string, name: RegExp): string[] {
  return /Chopmark refused the read/.test(answer) && name.test(answer) ? [] : [`${what}: not refused for the name: ${answer.slice(0, 220)}`];
}

/** How many of the write-ahead log's files hold `tag`: a message that was sent is in one of them. */
async function inTheLog(tag: string): Promise<number> {
  await s.db.query('SELECT pg_catalog.pg_switch_wal()');
  const r = await s.db.query("SELECT count(*) AS n FROM pg_catalog.pg_ls_waldir() w WHERE pg_catalog.position(pg_catalog.convert_to($1, 'UTF8') IN pg_catalog.pg_read_binary_file('pg_wal/' || w.name)) > 0".replace('pg_catalog.position', 'position'), [tag]);
  return Number(r.rows[0].n);
}

test('READ-R6-01: pg_logical_emit_message is refused after each form of string, comment and quoted name, and no message is sent', async () => {
  const problems: string[] = [];
  for (const [i, [what, sql]] of hidden(`pg_catalog.${EMIT}(false, 'chopmark-test', 'hidden-@')`).entries()) {
    const tag = `hidden-${i}-`;
    problems.push(...notRefused(what, await said(sql.replace('hidden-@', tag)), new RegExp(EMIT)));
    if ((await inTheLog(tag)) > 0) problems.push(`${what}: the message is in the write-ahead log`);
  }
  assert.deepEqual(problems, []);
});

test('READ-R6-02: a statement that holds the name only in a string or a comment is refused too, in any letter case', async () => {
  const problems: string[] = [];
  for (const [what, sql] of [
    ['in a string', `SELECT '${EMIT}' AS name`],
    ['in a comment', `SELECT 1 -- ${EMIT}`],
    ['in a block comment, in capitals', `SELECT 1 /* ${EMIT.toUpperCase()} */`],
    ['in a text that query_to_xml runs', `SELECT pg_catalog.query_to_xml('SELECT ${EMIT}(false, ''chopmark-test'', ''in-xml'')', true, true, '')`],
  ] as const) {
    problems.push(...notRefused(what, await said(sql), new RegExp(EMIT, 'i')));
  }
  if ((await inTheLog('in-xml')) > 0) problems.push('the message of the text that query_to_xml runs is in the write-ahead log');
  assert.deepEqual(problems, []);
});

test('READ-R6-03: the name as a U&"..." identifier with escapes is refused, with UESCAPE and without', async () => {
  const problems: string[] = [];
  const args = (tag: string) => `(false, 'chopmark-test', '${tag}')`;
  for (const [tag, what, sql] of [
    ['esc-one-', 'one escape', `SELECT pg_catalog.U&"pg_logical_emit_messag\\0065"${args('esc-one-')}`],
    ['esc-long-', 'six-digit escapes, in capitals', `SELECT pg_catalog.u&"\\+000070g\\+00005Flogical_emit_message"${args('esc-long-')}`],
    ['esc-other-', 'UESCAPE', `SELECT pg_catalog.U&"pg!005Flogical!005Femit_message" UESCAPE '!'${args('esc-other-')}`],
  ] as const) {
    problems.push(...notRefused(what, await said(sql), new RegExp(EMIT)));
    if ((await inTheLog(tag)) > 0) problems.push(`${what}: the message is in the write-ahead log`);
  }
  problems.push(...notRefused('an advisory lock', await said('SELECT pg_catalog.U&"pg_advisory\\005Flock"(1)'), /advisory lock/));
  problems.push(...notRefused('pg_cancel_backend', await said('SELECT pg_catalog.U&"pg_cancel\\005Fbackend"(0)'), /pg_cancel_backend/));
  assert.deepEqual(problems, []);
});

test('READ-R6-04: an advisory lock function is refused after each form of string, comment and quoted name', async () => {
  const problems: string[] = [];
  for (const [what, sql] of hidden('SELECT 1 FROM pg_catalog.pg_advisory_xact_lock(4242)')) problems.push(...notRefused(what, await said(sql), /advisory lock/));
  problems.push(...notRefused('in a string', await said("SELECT 'pg_try_advisory_lock(1)'"), /advisory lock/));
  assert.deepEqual(problems, []);
});

test('READ-R6-05: pg_terminate_backend and pg_cancel_backend are refused in each form, and another session of the same role lives', async () => {
  // Another session of the reader role, as a second read is.
  const { readerUrl } = JSON.parse((await import('node:fs')).readFileSync(`${s.dataDir}/config.json`, 'utf8'));
  const { default: driver } = await import('pg');
  const other: pg.Client = new driver.Client({ connectionString: readerUrl });
  other.on('error', () => {});
  await other.connect();
  const problems: string[] = [];
  try {
    const { pid } = (await other.query('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0];
    for (const name of ['pg_cancel_backend', 'pg_terminate_backend']) {
      const call = `pg_catalog.${name}(${pid})`;
      for (const [what, sql] of [['the plain call', `SELECT ${call}`], ['in capitals', `SELECT ${name.toUpperCase()}(${pid})`], ['in double quotes', `SELECT "${name}"(${pid})`], ...hidden(call)] as [string, string][]) {
        problems.push(...notRefused(`${name}, ${what}`, await said(sql), new RegExp(name, 'i')));
      }
    }
    const lives = (await s.db.query('SELECT count(*) AS n FROM pg_catalog.pg_stat_activity WHERE pid = $1 AND usename = $2', [pid, READER])).rows[0].n;
    if (Number(lives) !== 1) problems.push('a read ended another session of its own role');
  } finally {
    await other.end().catch(() => {});
  }
  assert.deepEqual(problems, []);
});

// The limit, kept on purpose: no check of the text can see this. What closes it is the right.
test('READ-R6-06 (control, a known limit): a name joined from two strings inside query_to_xml passes the check; with the right taken from everyone Postgres refuses it', async () => {
  const joined = (tag: string) => `SELECT pg_catalog.query_to_xml('SELECT pg_logical_emit_' || 'message(false, ''chopmark-test'', ''${tag}'')', true, true, '')`;
  const before = await said(joined('joined-one-'));
  assert.doesNotMatch(before, /Chopmark refused the read/);
  assert.ok((await inTheLog('joined-one-')) > 0, `the message was sent, as the docs say it can be: ${before.slice(0, 300)}`);
  const forms = (await s.db.query("SELECT p.oid::pg_catalog.regprocedure::text AS f FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace", [EMIT])).rows;
  for (const { f } of forms) await s.db.query(`REVOKE EXECUTE ON FUNCTION ${f} FROM PUBLIC`);
  try {
    assert.match(await said(joined('joined-two-')), /permission denied for function pg_logical_emit_message/);
    assert.equal(await inTheLog('joined-two-'), 0);
  } finally {
    for (const { f } of forms) await s.db.query(`GRANT EXECUTE ON FUNCTION ${f} TO PUBLIC`);
  }
});

test('READ-R6-07 (control): ordinary reads with E-strings, dollar quotes, nested comments, U& and quoted names work', async () => {
  for (const [sql, rows] of [
    ['SELECT id, owner FROM public.accounts ORDER BY id', [['1', 'one'], ['2', 'two']]],
    ["SELECT E'it\\'s', 'it''s'", [["it's", "it's"]]],
    ["SELECT $$it's$$, $a$ $$ $a$", [["it's", ' $$ ']]],
    ["SELECT 1 /* a /* nested ' */ comment */", [['1']]],
    ['SELECT 1 AS "\'", 2 AS "/*"', [['1', '2']]],
    ['SELECT U&"own\\0065r" FROM public.accounts WHERE id = 1', [['one']]],
    ['SELECT U&"own!0065r" UESCAPE \'!\' FROM public.accounts WHERE id = 1', [['one']]],
    ["SELECT 'advisory', 'terminate', 'cancel', 'logical message'", [['advisory', 'terminate', 'cancel', 'logical message']]],
  ] as [string, string[][]][]) {
    assert.deepEqual((await s.agent.call('read', { sql })).rows, rows, sql);
  }
});
