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
// Round seven (rulings R7-UESCAPE-1, -2 and R7-WORDS-1). A U&"..." name declares its own escape character,
// and the check tried only those that can be seen. Postgres takes nearly every single byte there, control
// characters too (0x0b up to Postgres 16), so a name escaped with 0x01 passed, and the message was sent.
//
//   READ-R7-01  the message, with 0x01, 0x08, 0x0b, 0x1f and 0x7f as the escape character, and the
//               backslash: refused, and nothing is in the write-ahead log;
//   READ-R7-02  every one-byte character this server takes there: pg_cancel_backend and an advisory lock
//               function are refused;
//   READ-R7-03  (control) a character of more than one byte: Postgres itself refuses it;
//   READ-R7-04  (control, a known limit) a name spelled with escapes in a string, or in two adjacent
//               strings, that query_to_xml runs passes the check; without the right Postgres refuses it;
//   READ-R7-05  the refusal says that the statement names the function, and does not say that it calls
//               it: a column whose name holds one is refused too.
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

/** A name as a U&"..." identifier with this escape character: `code` stands for the character left out, and so does each character that is the escape character itself. */
const escapedName = (start: string, code: string, rest: string, escape: string): string => {
  const plainly = (text: string): string => text.replaceAll(escape, `${escape}${escape.codePointAt(0)!.toString(16).padStart(4, '0')}`);
  return `U&"${plainly(start)}${escape}${code}${plainly(rest)}" UESCAPE '${escape}'`;
};
const hex = (c: string): string => `0x${c.codePointAt(0)!.toString(16).padStart(2, '0')}`;

/** Whether this server takes a character after UESCAPE. */
async function taken(escape: string): Promise<boolean> {
  try {
    return (await s.db.query(`SELECT ${escapedName('own', '0065', 'r', escape)} AS v FROM public.accounts WHERE id = 1`)).rows[0].v === 'one';
  } catch {
    return false;
  }
}

test('READ-R7-01: pg_logical_emit_message is refused whatever escape character its U&"..." name declares, control characters too, and no message is sent', async () => {
  const problems: string[] = [];
  let tried = 0;
  for (const escape of ['\\', '\u0001', '\u0008', '\u000b', '\u001f', '\u007f']) {
    if (!(await taken(escape))) {
      assert.equal(escape, '\u000b', `this server does not take ${hex(escape)}`);
      continue;
    }
    tried += 1;
    const tag = `uescape-${hex(escape)}-`;
    problems.push(...notRefused(hex(escape), await said(`SELECT ${escapedName('pg_logical_emit_messag', '0065', '', escape)} (false, 'chopmark-test', '${tag}')::text`), new RegExp(EMIT)));
    if ((await inTheLog(tag)) > 0) problems.push(`${hex(escape)}: the message is in the write-ahead log`);
  }
  // The same character, written as an escape of an E'' string.
  const tag = 'uescape-e-string-';
  problems.push(...notRefused("E'\\x01'", await said(`SELECT U&"pg_logical_emit_messag\u00010065" UESCAPE E'\\x01' (false, 'chopmark-test', '${tag}')::text`), new RegExp(EMIT)));
  if ((await inTheLog(tag)) > 0) problems.push("E'\\x01': the message is in the write-ahead log");
  assert.ok(tried >= 5);
  assert.deepEqual(problems, []);
});

test('READ-R7-02: with every one-byte escape character this server takes, pg_cancel_backend and an advisory lock function are refused', async () => {
  const passed: string[] = [];
  let tried = 0;
  for (let c = 1; c < 128; c += 1) {
    const escape = String.fromCharCode(c);
    if (!(await taken(escape))) continue;
    tried += 1;
    // Process 0 is no backend, and a lock ends with the read: neither does anything where it passes.
    if (notRefused('', await said(`SELECT ${escapedName('pg_cancel', '005F', 'backend', escape)} (0)`), /pg_cancel_backend/).length) passed.push(`pg_cancel_backend with ${hex(escape)}`);
    if (notRefused('', await said(`SELECT ${escapedName('pg_advisory', '005F', 'xact_lock', escape)} (4242)::text`), /advisory lock/).length) passed.push(`pg_advisory_xact_lock with ${hex(escape)}`);
  }
  assert.ok(tried > 90, `this server takes ${tried} characters`);
  assert.deepEqual(passed, []);
});

test('READ-R7-03 (control): an escape character of more than one byte is refused by Postgres itself', async () => {
  for (const escape of ['\u00e9', '\u20ac', '\u{1f600}']) {
    assert.equal(await taken(escape), false, hex(escape));
    const tag = `uescape-${hex(escape)}-`;
    assert.match(await said(`SELECT ${escapedName('pg_logical_emit_messag', '0065', '', escape)} (false, 'chopmark-test', '${tag}')::text`), /refused/);
    assert.equal(await inTheLog(tag), 0);
  }
});

// The limit, kept on purpose: such a string is read as a name only by the function that runs it.
test('READ-R7-04 (control, a known limit): a name spelled with escapes in a string, or in two adjacent strings, passes the check; with the right taken from everyone Postgres refuses it', async () => {
  const spelled: [string, (tag: string) => string][] = [
    ["an E'' string", (tag) => `E'SELECT pg_logical_emit_mess\\x61ge(false, ''chopmark-test'', ''${tag}'')'`],
    ["a U&'' string", (tag) => `U&'SELECT pg_logical_emit_mess\\0061ge(false, ''chopmark-test'', ''${tag}'')'`],
    ['adjacent strings', (tag) => `'SELECT pg_logical_emit_mess'\n'age(false, ''chopmark-test'', ''${tag}'')'`],
  ];
  const run = (text: string): Promise<string> => said(`SELECT pg_catalog.query_to_xml(${text}, true, true, '')`);
  for (const [i, [what, text]] of spelled.entries()) {
    const answer = await run(text(`spelled-${i}-`));
    assert.doesNotMatch(answer, /Chopmark refused the read/, what);
    assert.ok((await inTheLog(`spelled-${i}-`)) > 0, `${what}: the message was sent, as the docs say it can be: ${answer.slice(0, 300)}`);
  }
  const forms = (await s.db.query("SELECT p.oid::pg_catalog.regprocedure::text AS f FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace", [EMIT])).rows;
  for (const { f } of forms) await s.db.query(`REVOKE EXECUTE ON FUNCTION ${f} FROM PUBLIC`);
  try {
    for (const [i, [what, text]] of spelled.entries()) {
      assert.match(await run(text(`denied-${i}-`)), /permission denied for function pg_logical_emit_message/, what);
      assert.equal(await inTheLog(`denied-${i}-`), 0, what);
    }
  } finally {
    for (const { f } of forms) await s.db.query(`GRANT EXECUTE ON FUNCTION ${f} TO PUBLIC`);
  }
});

test('READ-R7-05: the refusal says that the statement names the function, not that it calls it', async () => {
  const problems: string[] = [];
  for (const [what, sql, name] of [
    ['a column whose name holds the function\'s', 'SELECT pg_cancel_backend_count FROM public.accounts', 'pg_cancel_backend'],
    ['pg_terminate_backend in a comment', 'SELECT 1 /* pg_terminate_backend */', 'pg_terminate_backend'],
    ['pg_logical_emit_message in a string', `SELECT '${EMIT}'`, EMIT],
    ['an advisory lock function in a string', "SELECT 'pg_advisory_lock'", 'advisory lock function'],
  ] as const) {
    const answer = await said(sql);
    problems.push(...notRefused(what, answer, new RegExp(name)));
    const sentence = /Chopmark refused the read: [^.]*/.exec(answer)?.[0] ?? '';
    if (/\bcalls?\b/.test(sentence)) problems.push(`${what}: the refusal says that it calls the function: ${sentence}`);
    if (!/\bnames?\b|\bholds the name\b/.test(sentence)) problems.push(`${what}: the refusal does not say that it names the function: ${sentence}`);
  }
  assert.deepEqual(problems, []);
});
