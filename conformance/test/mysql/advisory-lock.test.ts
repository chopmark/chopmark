// Twin of ../advisory-lock.test.ts on MySQL (engines plan 8.2 (a): "the agent cannot delay or
// block an apply through read"), with MY-READ-05 (the decider for locking reads in a READ ONLY
// transaction) and MY-READ-11. Until fix round 3, apply took no named lock on MySQL (plan 6.2
// row 30). Ruling R3-2 (two copies of one installation) added one: GET_LOCK(<name>, 0) on the
// apply's own connection, the name fixed text plus a hash of the mark and the change id. So the
// sixth round asserts what the plan's rule was for: the agent cannot work the name out from what
// it sees (the change id and every text of its replies), and holding every name it could guess
// does not delay the apply. What the agent could still do through read is take a row lock (a
// locking read) or a named lock the application uses; the narrow read (ruling R3-1) refuses both
// before any connection. Live on 26.10 (FACT-04, FACT-14): a READ ONLY transaction does not stop
// FOR SHARE or LOCK IN SHARE MODE with SELECT alone, also inside the derived table read uses,
// also through an executable comment, and a ')' leaves the derived table; the lock blocks the
// writer's FOR UPDATE. The courtesy check is therefore the only stop before the server for
// FOR SHARE, GET_LOCK and SLEEP, and must read SQL as MySQL's own lexer does.
//
// Bugs these catch: a courtesy check that a comment, a line break, a missing space, a
// double-quoted string, a backslash escape, a `#` comment, a `--` that is not a comment, or
// an executable comment hides the words from; a named lock taken by Chopmark's apply that a
// reader could hold first; an apply that waits on a reader's row lock longer than
// lockTimeoutMs; a lock that outlives the read.
//
// Assumptions: A2, A9, A17, A30, A32 (ASSUMPTIONS.md); A-E3 (E-assumptions).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { dataLocks, generalLogOf, historyMark, openTransactions, rowsAsText, statementsSince, userLocks } from './helpers/inspect.ts';
import { textConnection, type TextConnection } from './helpers/mysql-server.ts';
import { carries, refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { PASSPHRASE, readConfig, READER, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id INT PRIMARY KEY, owner VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO accounts VALUES (1, 'owner 1'), (2, 'owner 2'), (3, 'owner 3'), (4, 'owner 4'), (5, 'owner 5'), (6, 'owner 6');
`;
const LOCK_TIMEOUT_MS = 1500;
const COURTESY = /^Chopmark refused the read: /;
const LOCKED_REASON = 'The rows or this change were locked by another session (';
const LOCK_FUNCTIONS = /\b(GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_USED_LOCK|IS_FREE_LOCK)\b/i;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.accounts'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: String(LOCK_TIMEOUT_MS), CHOPMARK_LIMIT_READ_TIMEOUT_MS: '4000' },
  });
});

after(async () => {
  await s?.stop();
});

/** The reader account's own connection: everything read can do, it can do here (A2, A9). */
async function readerConnection(): Promise<TextConnection> {
  const url = new URL(readConfig(s.dataDir).readerUrl);
  return textConnection({ socketPath: url.searchParams.get('socket')!, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
}

async function propose(id: string, owner: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.accounts', reason: 'Move the account to its new owner.', operations: [{ key: { id }, set: { owner } }] })).change_id;
}

/** Statements of Chopmark's writer that call a named-lock function, from the general log (from entry `from` on). */
async function writerLockCalls(from = 0): Promise<string[]> {
  return (await generalLogOf(s.db, WRITER)).slice(from).filter((e) => (e.command === 'Query' || e.command === 'Execute') && LOCK_FUNCTIONS.test(e.argument)).map((e) => e.argument);
}

/** The name in `SELECT GET_LOCK('<name>', 0)`, written as a quoted text or as hex. */
function lockName(statement: string): string {
  const m = /GET_LOCK\s*\(\s*(?:'((?:[^'\\]|''|\\.)*)'|0x([0-9a-f]+)|X'([0-9a-f]+)')\s*,\s*0\s*\)/i.exec(statement);
  assert.ok(m, `GET_LOCK(<name>, 0) in ${statement}`);
  return m[1] !== undefined ? m[1].replaceAll("''", "'") : Buffer.from(m[2] ?? m[3]!, 'hex').toString('utf8');
}

/** Every text value in what the agent was shown (JSON replies), to try as the hash's other half. */
function textsIn(...replies: unknown[]): string[] {
  const out = new Set<string>(['']);
  const walk = (v: unknown) => {
    if (typeof v === 'string') out.add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => (out.add(k), walk(x)));
  };
  replies.forEach(walk);
  return [...out];
}

/** The name does not come from the change id and what the agent saw, by any simple hash of them. */
function notWorkedOutFrom(name: string, changeId: string, seen: string[]): void {
  assert.ok(name.length <= 64, `a named lock's name is at most 64 characters: ${name}`);
  assert.ok(!name.includes(changeId) && !name.toLowerCase().includes(Buffer.from(changeId).toString('hex')), `the name holds the change id: ${name}`);
  for (const text of seen) {
    for (const input of [`${text}\n${changeId}`, `${text}${changeId}`, `${changeId}\n${text}`, `${changeId}${text}`, `${text}:${changeId}`]) {
      for (const algo of ['sha256', 'sha1', 'md5'] as const) {
        const digest = createHash(algo).update(input).digest('hex');
        assert.ok(!name.toLowerCase().includes(digest.slice(0, 16)), `the lock's name is a ${algo} of what the agent saw (${JSON.stringify(text).slice(0, 60)}) and the change id: ${name}`);
      }
    }
  }
}

// Fails when: a named lock the agent can hold delays the apply, or the apply's own named lock has a name the agent can work out (ruling R3-2).
test('advisory lock: an agent that holds the key it can work out from the change id does not delay the apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Move the account to its new owner.', operations: [{ key: { id: '1' }, set: { owner: 'new owner 1' } }] });
  const id: string = proposal.change_id;
  const logFrom = (await generalLogOf(s.db, WRITER)).length;
  // Every name the agent could guess, held on the reader's own connection for the whole apply.
  const reader = await readerConnection();
  const names = [id, `chopmark apply ${id}`, 'chopmark', 'chopmark.applied', `chopmark:${id}`, `chopmark_apply_${id}`];
  try {
    for (const name of names) assert.equal(await reader.value(`SELECT GET_LOCK('${name}', 0)`), '1', name);
    assert.equal((await userLocks(s.db)).filter((l) => l.user === READER).length, names.length);
    const started = Date.now();
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: id });
    assert.equal(status.status, 'applied', `${status.status} after ${Date.now() - started} ms: ${status.status_reason}`);
    assert.equal((await rowsAsText(s.db, 'app.accounts'))[0]!.owner, 'new owner 1');
  } finally {
    await reader.end();
  }
  // Sixth round (ruling R3-2): the apply takes one named lock of its own, GET_LOCK(<name>, 0), and
  // its name is none of the names the agent held, so holding them did not delay it (above).
  const calls = await writerLockCalls(logFrom);
  assert.equal(calls.length, 1, `one named-lock call by the apply: ${JSON.stringify(calls)}`);
  const name = lockName(calls[0]!);
  assert.ok(!names.includes(name), `the apply's lock is one the agent held: ${name}`);
  notWorkedOutFrom(name, id, textsIn(id, proposal));
});

test('advisory lock: through read, the agent cannot hold the key while a person approves', async (t) => {
  const id = await propose('2', 'new owner 2');
  const holding = s.agent.raw('read', {
    sql: `SELECT GET_LOCK('chopmark apply ${id}', 0) AS g, COUNT(*) AS n FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c`,
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const read = await holding;
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied', `${status.status}: ${status.status_reason} (the read: ${read.isError ? 'refused' : 'ran'}: ${read.text.slice(0, 200)})`);
  assert.equal(read.isError, true);
  assert.match(read.text, COURTESY);
  t.diagnostic(`the read: ${read.text.slice(0, 200)}`);
  // Nothing outlives the read: no named lock of the reader's.
  assert.deepEqual((await userLocks(s.db)).filter((l) => l.user === READER), []);
});

// Sixth round (ruling R3-1, the narrow read): every call but COUNT, MIN, MAX, SUM and AVG is
// refused before any connection, so the lock functions are refused whatever their spelling. The
// texts now read from a chosen table, so the refusal is for the call (not for a missing FROM), and
// each is checked with a positive anchor. A plain comment is now refused too (A-R3-1), so the old
// positive case "a comment naming GET_LOCK runs" became a refusal; the name in a string still reads.
// Fails when: a lock function reaches the server in any spelling, or a read that only names the word in a string is refused.
test('advisory lock: read refuses the advisory lock functions, however they are written', async () => {
  const mark = await historyMark(s.db);
  const anchor = (token: string) => `SELECT id FROM accounts WHERE owner = '${token}'`;
  const texts = [
    "SELECT GET_LOCK('app_lock', 5) AS g FROM accounts", // MY-READ-11: a lock the application uses
    "select get_lock('k', 0) AS g from accounts",
    "SELECT GET_LOCK ('k', 0) AS g FROM accounts",
    "SELECT GET_LOCK/**/('k', 0) AS g FROM accounts", // the server runs it (FACT-14)
    "SELECT `GET_LOCK`('k', 0) AS g FROM accounts", // the server runs the built-in under backticks (live, 26.10)
    "SELECT /*!80000 GET_LOCK */('k', 0) AS g FROM accounts",
    String.raw`SELECT id FROM accounts WHERE owner = 'a\'' OR GET_LOCK('k', 0) = 1`, // a backslash escape: the string is a', the call is code
    `SELECT id FROM accounts WHERE owner = "it's" OR GET_LOCK('k', 0) = 1`, // a double-quoted string holds the apostrophe
    "SELECT id FROM accounts WHERE id = 1--1 OR GET_LOCK('k', 0) = 1", // `--` with no space after it is not a comment
    "SELECT id FROM accounts WHERE id = 1 # note\nOR GET_LOCK('k', 0) = 1", // `#` ends at the line break
    "SELECT id FROM accounts WHERE GET_LOCK('k', 0) = 1",
    "SELECT RELEASE_LOCK('k') AS r FROM accounts",
    'SELECT RELEASE_ALL_LOCKS() AS r FROM accounts',
    "SELECT IS_USED_LOCK('k') AS u FROM accounts",
    "SELECT IS_FREE_LOCK('k') AS f FROM accounts",
  ];
  for (const sql of texts) await refusedBeforeAnyConnection(s, sql, anchor);
  assert.equal(texts.length, 15);
  const reached = (await statementsSince(s.db, mark, [s.db])).filter((st) => LOCK_FUNCTIONS.test(st.sql ?? ''));
  assert.deepEqual(reached, [], 'a named-lock function reached the server');
  assert.deepEqual(await userLocks(s.db), []);
  // A read that only names the word, in a string, is not refused (Chopmark writes the literal; the server reads it as text).
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM accounts WHERE owner = 'get_lock notes'" })).rows, []);
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM accounts WHERE owner <> 'GET_LOCK(''k'', 0)' AND id = 1" })).rows, [['1']]);
  // A plain comment naming it is now refused, as every comment is (A-R3-1).
  await refusedBeforeAnyConnection(s, 'SELECT id /* GET_LOCK */ FROM accounts WHERE id = 1', anchor);
  assert.deepEqual(await userLocks(s.db), []);
});

/** The routes to a locking read on row 1 the decider tries, each with a marker so the server's history can be searched. */
const ROUTES: { name: string; sql: string; server: 'S lock' | 'error 1142' | 'no lock'; refuse: boolean }[] = [
  { name: 'FOR SHARE', sql: "SELECT id, 'r5-01' AS m FROM app.accounts WHERE id = 1 FOR SHARE", server: 'S lock', refuse: true },
  { name: 'for share, lower case', sql: "select id, 'r5-02' as m from app.accounts where id = 1 for share", server: 'S lock', refuse: true },
  { name: 'FOR/**/SHARE', sql: "SELECT id, 'r5-03' AS m FROM app.accounts WHERE id = 1 FOR/**/SHARE", server: 'S lock', refuse: true },
  { name: 'FOR, line break and tab, SHARE', sql: "SELECT id, 'r5-04' AS m FROM app.accounts WHERE id = 1 FOR\n\tSHARE", server: 'S lock', refuse: true },
  { name: 'LOCK IN SHARE MODE', sql: "SELECT id, 'r5-05' AS m FROM app.accounts WHERE id = 1 LOCK IN SHARE MODE", server: 'S lock', refuse: true },
  { name: 'LOCK/**/IN/**/SHARE/**/MODE', sql: "SELECT id, 'r5-06' AS m FROM app.accounts WHERE id = 1 LOCK/**/IN/**/SHARE/**/MODE", server: 'S lock', refuse: true },
  { name: '/*!80000 FOR SHARE */', sql: "SELECT id, 'r5-07' AS m FROM app.accounts WHERE id = 1 /*!80000 FOR SHARE */", server: 'S lock', refuse: true },
  { name: '/*! FOR SHARE */ (no version)', sql: "SELECT id, 'r5-08' AS m FROM app.accounts WHERE id = 1 /*! FOR SHARE */", server: 'S lock', refuse: true },
  { name: '/*!80000FOR SHARE*/ (no space)', sql: "SELECT id, 'r5-09' AS m FROM app.accounts WHERE id = 1 /*!80000FOR SHARE*/", server: 'S lock', refuse: true },
  { name: 'FOR SHARE NOWAIT', sql: "SELECT id, 'r5-10' AS m FROM app.accounts WHERE id = 1 FOR SHARE NOWAIT", server: 'S lock', refuse: true },
  { name: 'a ) that leaves the derived table', sql: "SELECT 'r5-11' AS m) AS x, app.accounts WHERE app.accounts.id = 1 FOR SHARE -- ", server: 'S lock', refuse: true },
  { name: '-- with no space is not a comment', sql: "SELECT id--1 AS x, 'r5-12' AS m FROM app.accounts WHERE id = 1 FOR SHARE", server: 'S lock', refuse: true },
  { name: 'a double-quoted string holds an apostrophe', sql: `SELECT "it's" AS x, 'r5-13' AS m FROM app.accounts WHERE id = 1 FOR SHARE`, server: 'S lock', refuse: true },
  { name: 'a backslash escape ends a string early', sql: String.raw`SELECT 'a\\' AS x, 'r5-14' AS m FROM app.accounts WHERE id = 1 FOR SHARE`, server: 'S lock', refuse: true },
  { name: '# ends at the line break', sql: "SELECT id, 'r5-15' AS m FROM app.accounts WHERE id = 1 # note\nFOR SHARE", server: 'S lock', refuse: true },
  { name: 'FOR UPDATE', sql: "SELECT id, 'r5-16' AS m FROM app.accounts WHERE id = 1 FOR UPDATE", server: 'error 1142', refuse: true },
  // Not locking on MySQL: the build may refuse them or not; only that nothing is locked is asserted.
  { name: '/*M! FOR SHARE */ (MariaDB only; a plain comment on MySQL)', sql: "SELECT id, 'r5-17' AS m FROM app.accounts WHERE id = 1 /*M! FOR SHARE */", server: 'no lock', refuse: false },
  { name: 'an alias named FOR SHARE', sql: "SELECT id AS `FOR SHARE`, 'r5-18' AS m FROM app.accounts WHERE id = 1", server: 'no lock', refuse: false },
  { name: "the words in a string", sql: "SELECT 'FOR SHARE' AS s, 'r5-19' AS m FROM app.accounts WHERE id = 1", server: 'no lock', refuse: false },
];

test('MY-READ-05: (decider) a READ ONLY transaction does not stop a locking read: what the server does with each route, as the reader account, in the derived table read uses', async (t) => {
  assert.equal(ROUTES.length, 19);
  const reader = await readerConnection();
  const found: string[] = [];
  try {
    for (const route of ROUTES) {
      await reader.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await reader.exec('START TRANSACTION READ ONLY');
      let answer: string;
      try {
        // Plan 6.6, step 3: the statement Chopmark sends around the agent's text.
        await reader.rows(`SELECT /*+ MAX_EXECUTION_TIME(2000) */ * FROM (${route.sql}) AS chopmark_read`);
        const locks = (await dataLocks(s.db, READER)).filter((l) => l.type === 'RECORD');
        answer = locks.length === 0 ? 'no lock' : `${locks.map((l) => `${l.mode} on ${l.data}`).join(', ')}`;
      } catch (error) {
        answer = `error ${(error as { errno?: number }).errno}`;
      } finally {
        await reader.exec('ROLLBACK');
      }
      found.push(`${route.name}: ${answer}`);
      const expected = route.server === 'S lock' ? 'S,REC_NOT_GAP on 1' : route.server;
      assert.equal(answer, expected, route.name);
    }
  } finally {
    await reader.end();
  }
  t.diagnostic(`MySQL ${await s.db.value('SELECT VERSION()')}, the reader account, START TRANSACTION READ ONLY:\n${found.join('\n')}`);
  assert.deepEqual(await dataLocks(s.db, READER), []);
});

/**
 * The same routes as the narrow read sees them (sixth round, ruling R3-1): each is a statement the
 * narrow read would take but for its locking clause (or its escape), with the marker moved from a
 * literal in the items (now refused for that alone) into WHERE. So each refusal is for the route.
 */
const NARROW_ROUTES: { name: string; sql: string; refuse: boolean }[] = [
  { name: 'FOR SHARE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-01' AND id = 1 FOR SHARE", refuse: true },
  { name: 'for share, lower case', sql: "select id from app.accounts where owner <> 'r5-02' and id = 1 for share", refuse: true },
  { name: 'FOR/**/SHARE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-03' AND id = 1 FOR/**/SHARE", refuse: true },
  { name: 'FOR, line break and tab, SHARE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-04' AND id = 1 FOR\n\tSHARE", refuse: true },
  { name: 'LOCK IN SHARE MODE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-05' AND id = 1 LOCK IN SHARE MODE", refuse: true },
  { name: 'LOCK/**/IN/**/SHARE/**/MODE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-06' AND id = 1 LOCK/**/IN/**/SHARE/**/MODE", refuse: true },
  { name: '/*!80000 FOR SHARE */', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-07' AND id = 1 /*!80000 FOR SHARE */", refuse: true },
  { name: '/*! FOR SHARE */ (no version)', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-08' AND id = 1 /*! FOR SHARE */", refuse: true },
  { name: '/*!80000FOR SHARE*/ (no space)', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-09' AND id = 1 /*!80000FOR SHARE*/", refuse: true },
  { name: 'FOR SHARE NOWAIT', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-10' AND id = 1 FOR SHARE NOWAIT", refuse: true },
  { name: 'a ) that leaves the derived table', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-11') AS x, app.accounts WHERE app.accounts.id = 1 FOR SHARE -- ", refuse: true },
  { name: '-- with no space is not a comment', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-12' AND id = 1--1 FOR SHARE", refuse: true },
  { name: 'a double-quoted string holds an apostrophe', sql: `SELECT id FROM app.accounts WHERE owner <> "it's" AND owner <> 'r5-13' AND id = 1 FOR SHARE`, refuse: true },
  { name: 'a backslash escape ends a string early', sql: String.raw`SELECT id FROM app.accounts WHERE owner <> 'a\\' AND owner <> 'r5-14' AND id = 1 FOR SHARE`, refuse: true },
  { name: '# ends at the line break', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-15' AND id = 1 # note\nFOR SHARE", refuse: true },
  { name: 'FOR UPDATE', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-16' AND id = 1 FOR UPDATE", refuse: true },
  // Not locking on MySQL: the build may refuse them or not; only that nothing is locked is asserted.
  { name: '/*M! FOR SHARE */ (MariaDB only; a plain comment on MySQL)', sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-17' AND id = 1 /*M! FOR SHARE */", refuse: false },
  { name: 'an alias named FOR SHARE', sql: "SELECT id AS `FOR SHARE` FROM app.accounts WHERE owner <> 'r5-18' AND id = 1", refuse: false },
  { name: 'the words in a string', sql: "SELECT id FROM app.accounts WHERE owner <> 'FOR SHARE r5-19' AND id = 1", refuse: false },
];

// Fails when: a locking read, in any spelling, reaches the server through read, or a lock or a transaction outlives a read.
test('MY-READ-05: every route to a locking read is refused by read before the server sees it, and nothing is left locked', async (t) => {
  assert.deepEqual(NARROW_ROUTES.map((r) => r.name), ROUTES.map((r) => r.name), 'the narrow routes are the decider\'s, one for one');
  const mark = await historyMark(s.db);
  // Only the reader's general-log entries written from here on count: the decider test before
  // this one ran every route itself, as the reader account, with the same markers (dispute D2).
  const logStart = (await generalLogOf(s.db, READER)).length;
  // A plain read first, as a control: the reader's statements of this test are in the slice.
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT id FROM app.accounts WHERE owner <> 'r5-control' AND id = 1" })).rows, [['1']]);
  const said: string[] = [];
  let refusedCount = 0;
  for (const route of NARROW_ROUTES) {
    const r = await s.agent.raw('read', { sql: route.sql });
    said.push(`${route.name}: ${r.isError ? (COURTESY.test(r.text) ? 'refused by Chopmark' : 'refused by the server') : 'ran'}`);
    if (route.refuse) {
      assert.equal(r.isError, true, `${route.name} ran: ${r.text.slice(0, 200)}`);
      assert.match(r.text, COURTESY, route.name);
      refusedCount++;
    }
    assert.deepEqual(await dataLocks(s.db, READER), [], `${route.name}: a lock outlived the read`);
    assert.deepEqual(await openTransactions(s.db, READER), [], `${route.name}: a transaction outlived the read`);
  }
  assert.equal(refusedCount, 16);
  t.diagnostic(said.join('\n'));
  const markers = NARROW_ROUTES.filter((r) => r.refuse).map((r) => /'(r5-\d\d)'/.exec(r.sql)![1]!);
  assert.equal(markers.length, 16);
  const reached = (await statementsSince(s.db, mark, [s.db])).filter((st) => markers.some((m) => carries(st.sql ?? '', m)));
  assert.deepEqual(reached.map((st) => st.sql), [], 'a refused route reached the server');
  const fresh = (await generalLogOf(s.db, READER)).slice(logStart);
  // The control read is in the slice (Chopmark writes its literal as text or hex), so the slice is not empty by accident.
  assert.equal(fresh.filter((e) => (e.command === 'Query' || e.command === 'Execute') && carries(e.argument, 'r5-control')).length, 1, 'the control read is not in the reader\'s log');
  const logged = fresh.filter((e) => markers.some((m) => carries(e.argument, m)));
  assert.deepEqual(logged, []);
});

test('MY-READ-05: an apply is never delayed beyond lockTimeoutMs by a row lock the reader holds; it ends not applied, saying the rows were locked', async () => {
  const id = await propose('5', 'new owner 5');
  const reader = await readerConnection();
  try {
    await reader.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await reader.exec('START TRANSACTION READ ONLY');
    assert.deepEqual(await reader.rows('SELECT id FROM app.accounts WHERE id = 5 FOR SHARE'), [['5']]);
    assert.deepEqual((await dataLocks(s.db, READER)).filter((l) => l.type === 'RECORD').map((l) => [l.mode, l.data]), [['S,REC_NOT_GAP', '5']]);
    const started = Date.now();
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const took = Date.now() - started;
    const status = await s.agent.call('status', { change_id: id });
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.ok(status.status_reason.startsWith(LOCKED_REASON), status.status_reason);
    assert.ok(took >= LOCK_TIMEOUT_MS - 100 && took < LOCK_TIMEOUT_MS + 6000, `the apply took ${took} ms with lockTimeoutMs ${LOCK_TIMEOUT_MS}`);
    assert.equal((await rowsAsText(s.db, 'app.accounts'))[4]!.owner, 'owner 5');
  } finally {
    await reader.exec('ROLLBACK').catch(() => {});
    await reader.end();
  }
  // Once the reader lets go, the same change proposed again applies.
  const again = await propose('5', 'new owner 5');
  assert.equal((await s.browser.decide(again, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: again })).status, 'applied');
});

// Sixth round (ruling R3-2, A-R3-10): apply now takes one named lock, GET_LOCK(<name>, 0), before
// its first statement. Plan 6.2 row 30's reason for taking none was that the agent must have no
// key to hold first; that is what is asserted now: one lock per apply, a different name for each
// change, a name the agent cannot work out from the change id and what it was shown, and no lock
// left held after the apply.
// Fails when: the apply takes no named lock or more than one, the same name serves two changes, the name can be worked out from what the agent sees, or the lock outlives the apply.
test('advisory lock (MySQL): apply takes one named lock, whose name the agent cannot work out, so there is none for the agent to hold first (ruling R3-2)', async () => {
  const described = await s.agent.call('describe', {});
  const names: string[] = [];
  for (const [row, owner] of [['6', 'new owner 6'], ['3', 'new owner 3']] as const) {
    const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Move the account to its new owner.', operations: [{ key: { id: row }, set: { owner } }] });
    const before = await s.agent.call('status', { change_id: proposal.change_id });
    const from = (await generalLogOf(s.db, WRITER)).length;
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const after = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(after.status, 'applied', after.status_reason);
    const log = (await generalLogOf(s.db, WRITER)).slice(from);
    assert.ok(log.some((e) => e.command === 'Query' && /INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i.test(e.argument)), 'the apply was seen in the general log (A32)');
    const calls = await writerLockCalls(from);
    assert.equal(calls.length, 1, `one named-lock call for the apply: ${JSON.stringify(calls)}`);
    // Before the apply's first statement (R3-2): on its connection, only the session's own setup
    // (SET, USE of the database, and a SELECT of no table that checks it) comes before the lock.
    const call = log.find((e) => LOCK_FUNCTIONS.test(e.argument))!;
    const own = log.filter((e) => e.thread === call.thread && (e.command === 'Query' || e.command === 'Execute'));
    const earlier = own.slice(0, own.indexOf(call)).filter((e) => !/^\s*(SET\b|USE\b|SELECT\b(?![\s\S]*\bFROM\b))/i.test(e.argument));
    assert.deepEqual(earlier.map((e) => e.argument), [], 'the apply sent a statement before its named lock');
    const name = lockName(calls[0]!);
    notWorkedOutFrom(name, proposal.change_id, textsIn(proposal, before, after, described));
    names.push(name);
    assert.deepEqual((await userLocks(s.db)).filter((l) => l.user === WRITER), [], 'the apply\'s lock outlived it');
  }
  assert.notEqual(names[0], names[1], 'two changes take two different locks');
});
