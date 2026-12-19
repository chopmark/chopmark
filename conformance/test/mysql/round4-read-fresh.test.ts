// Rulings R4-7 and B3 (fix round 4, M6-rulings.md), "the read looks at what is there now", and two
// sentences of R4-8 on the read's side (M6-53, the performance_schema refusal).
//
//   R4-7  When a refusal rests on a fact from the cached shape (a type, an index, a column), the
//         sentence says it is from Chopmark's last look at the table, and Chopmark looks again
//         after it has replied, so the next read is judged on the current shape (M6-51, R6b-7).
//         On the read's own connection the object read must be a base table: a view in place of a
//         chosen table is refused, with a sentence that says so (M6-54). At serve start the
//         reader's MAX_USER_CONNECTIONS is compared with the permits plus 2; a difference is a
//         refusal with the --replace advice (M6-56).
//   B3    On its own connection the read first takes the tables' metadata locks, reads the shape,
//         checks every rule against it, and only then sends its statement. A shape that makes the
//         read one the rules refuse is refused there, saying the table changed since Chopmark's
//         last look. No statement runs on a shape that was not checked.
//
//   MY-R4-FRESH-01..03  a type, an index and a column changed and changed back, with no describe;
//   MY-R4-FRESH-04, -05 a column made TEXT and an index dropped after Chopmark's look: the heavy
//                       statement is never sent, the refusal says the table changed;
//   MY-R4-FRESH-06      while a read is between its shape read and its statement, the table cannot change;
//   MY-R4-FRESH-07      a view in place of a chosen table;
//   MY-R4-FRESH-08, -09 the reader's connection limit against the permits at serve start;
//   MY-R4-FRESH-12      a limit equal to or larger than the permits plus 2 starts (Addendum 2, C5);
//   MY-R4-FRESH-10      init's closing text names both ways a seal can be copied (M6-53);
//   MY-R4-FRESH-11      the performance_schema refusal says what was read and claims no cause.
//
// Assumptions: A-R7-17 to A-R7-21 (ASSUMPTIONS.md, "Seventh round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { carries, REFUSED_PREFIX, statementsOf, within } from './helpers/narrow.ts';
import { READER, restartServe, serveRefuses, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, ci VARCHAR(20) NOT NULL, v INT NOT NULL, w INT NOT NULL, KEY t_v (v)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a', 3, 1), (2, 'a', 2, 2), (3, 'b', 1, 3);
CREATE TABLE secret (id INT PRIMARY KEY, s VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO secret VALUES (7, 'not chosen');
`;
const ENV = { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };
/** The ruling's words for a fact that is from the cache: "Chopmark's last look" (or looked, read, saw). */
const LAST_LOOK = /last (look|looked|read|saw)/i;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], viaProxy: true, serveEnv: ENV });
});

after(async () => {
  s?.proxy?.disarm();
  if (s?.proxy?.holding()) s.proxy.release('forward');
  await s?.stop();
});

const read = (sql: string) => within(30_000, `an answer to ${sql.slice(0, 50)}`, s.agent.raw('read', { sql }));
const rowsOf = (a: { text: string }) => JSON.stringify(JSON.parse(a.text).rows);

/** The read is judged on the current shape, with no describe: at once, or within a few seconds of the last reply (Chopmark looks again after it has replied). */
async function soonAccepted(sql: string, rows: string, why: string): Promise<void> {
  let last = '';
  const answer = await waitFor(
    `the read to be judged on the current shape (${why})`,
    async () => {
      const a = await read(sql);
      last = a.text;
      return a.isError ? undefined : a;
    },
    6000,
    500,
  ).catch(() => assert.fail(`${why}: still refused 6 s later, with no describe in between: ${last.slice(0, 300)}`));
  assert.equal(rowsOf(answer), rows);
}

/** Read 1 makes Chopmark's cached shape the changed one; then the change is undone. Read 2 meets the stale fact. */
async function staleThenFresh(change: string, undo: string, sql: string, rows: string, what: string): Promise<void> {
  await s.db.exec(change);
  try {
    const first = await read(sql);
    assert.ok(first.isError, `with ${what}, the read is refused: ${first.text.slice(0, 200)}`);
  } finally {
    await s.db.exec(undo);
  }
  const second = await read(sql);
  if (second.isError) {
    assert.match(second.text, REFUSED_PREFIX, second.text);
    assert.match(second.text, LAST_LOOK, `the refusal states a fact that is no longer so (${what} was undone) and does not say it is from Chopmark's last look: ${second.text.slice(0, 300)}`);
  }
  await soonAccepted(sql, rows, what);
}

// Fails when: a refusal made from the cached shape is said as a fact and nothing looks again: "ci is a TEXT column" of a VARCHAR column until describe (M6-51).
test('MY-R4-FRESH-01 (M6-51): a column changed to TEXT and back: the refusal from the cache says it is from Chopmark\'s last look, and the next read is judged on the current shape with no describe', async () => {
  await staleThenFresh('ALTER TABLE app.t MODIFY ci TEXT NOT NULL', 'ALTER TABLE app.t MODIFY ci VARCHAR(20) NOT NULL', 'SELECT ci, COUNT(*) AS n FROM t GROUP BY ci ORDER BY ci', '[["a","2"],["b","1"]]', 'the column made TEXT');
});

// Fails when: "ORDER BY v is not the start of one index" is said of an index that is there again (R6b-7).
test('MY-R4-FRESH-02 (R6b-7): an index dropped and made again: the same', async () => {
  await staleThenFresh('ALTER TABLE app.t DROP KEY t_v', 'ALTER TABLE app.t ADD KEY t_v (v)', 'SELECT id FROM t ORDER BY v', '[["3"],["2"],["1"]]', 'the index dropped');
});

// Fails when: "app.t has no column named note2" is said of a column added after serve started, for ever (R6b-7).
test('MY-R4-FRESH-03 (R6b-7): a column added after Chopmark\'s look: the refusal says it is from the last look, and the next read finds the column', async () => {
  await s.db.exec("ALTER TABLE app.t ADD COLUMN note2 VARCHAR(10) NOT NULL DEFAULT 'n'");
  try {
    const first = await read('SELECT id, note2 FROM t WHERE id = 1');
    if (first.isError) {
      assert.match(first.text, REFUSED_PREFIX, first.text);
      assert.match(first.text, LAST_LOOK, `"no column" is said as a fact; the column is there: ${first.text.slice(0, 300)}`);
    }
    await soonAccepted('SELECT id, note2 FROM t WHERE id = 1', '[["1","n"]]', 'the column added');
  } finally {
    await s.db.exec('ALTER TABLE app.t DROP COLUMN note2');
    await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'the column dropped again').catch(() => {});
  }
});

/** After `change` (no describe, nothing read since), `sql` is a read the rules refuse on the table as it is now. */
async function changedSinceLastLook(change: string, undo: string, sql: string, heavy: RegExp, what: string): Promise<void> {
  // Chopmark's look is the current shape (an accepted read makes sure).
  await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'before the change');
  const mark = (await generalLogOf(s.db, READER)).length;
  await s.db.exec(change);
  try {
    const answer = await read(sql);
    assert.ok(answer.isError, `${what}: the read was answered: ${answer.text.slice(0, 200)}`);
    assert.match(answer.text, REFUSED_PREFIX, answer.text);
    const sent = statementsOf((await generalLogOf(s.db, READER)).slice(mark)).filter((e) => /MAX_EXECUTION_TIME/.test(e.argument) && heavy.test(e.argument));
    assert.deepEqual(sent.map((e) => e.argument.slice(0, 120)), [], `${what}: the statement was sent on a shape it was not checked against`);
    assert.match(answer.text, /chang/i, `${what}: the refusal does not say the table changed: ${answer.text.slice(0, 300)}`);
    assert.match(answer.text, LAST_LOOK, `${what}: the refusal does not say "since Chopmark's last look": ${answer.text.slice(0, 300)}`);
  } finally {
    await s.db.exec(undo);
  }
  await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'after the change was undone');
}

// Fails when: MAX(col), checked as bounded against the cached shape, runs on a column that is TEXT now (B3, R6b-8), or the refusal names the type as if nothing had changed.
test('MY-R4-FRESH-04 (B3): a column made TEXT after Chopmark\'s look, with no describe: MAX of it is never sent, and the refusal says the table changed since the last look', async () => {
  await changedSinceLastLook('ALTER TABLE app.t MODIFY ci LONGTEXT NOT NULL', 'ALTER TABLE app.t MODIFY ci VARCHAR(20) NOT NULL', 'SELECT MAX(ci) AS hi FROM t', /MAX\(/i, 'a column made LONGTEXT');
});

// Fails when: ORDER BY on an index that is gone is sent (a whole-table sort), or refused without saying the table changed.
test('MY-R4-FRESH-05 (B3): an index dropped after Chopmark\'s look, with no describe: ORDER BY on it is never sent, and the refusal says the table changed since the last look', async () => {
  await changedSinceLastLook('ALTER TABLE app.t DROP KEY t_v', 'ALTER TABLE app.t ADD KEY t_v (v)', 'SELECT id FROM t ORDER BY v', /ORDER BY/i, 'an index dropped');
});

// Fails when: the read reads the shape with no lock on the table, so the table can change before the statement is sent and the statement runs on a shape it was not checked against (R6b-8: "the docs say the tables are touched before the statement; they are not"); or it lets the lock go after its look and before its statement.
// Tenth round (dispute D-2): since A-R8-2 the read's first catalog statement is the look at the object's kind, made before the touch, so the case no longer pauses at "the first statement that names information_schema". It pauses at the read's look at the table's columns (information_schema.COLUMNS, made after the touch), and then again at the statement itself: an ALTER TABLE made at either moment must wait.
test('MY-R4-FRESH-06 (B3): between a read\'s look at the shape and its statement the table cannot change: an ALTER TABLE made then waits for the read', async () => {
  await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'before');
  // The read is held at its look at the table's columns, on its own connection.
  const paused = s.proxy!.arm(/information_schema\.COLUMNS/i, 'pause');
  const reply = s.agent.raw('read', { sql: 'SELECT MAX(ci) AS hi FROM t' });
  const other = await s.mysql.root();
  const alter = () =>
    other.exec('ALTER TABLE app.t MODIFY ci LONGTEXT NOT NULL').then(
      () => 'done',
      (e: Error & { errno?: number }) => `error ${e.errno}`,
    );
  try {
    await within(10_000, 'the read\'s look at the table\'s columns, at the proxy', paused);
    await other.exec('SET SESSION lock_wait_timeout = 1');
    assert.equal(await alter(), 'error 1205', 'the ALTER TABLE went through while the read was at its look at the shape: the read read the shape with no metadata lock on its table');
    // Then held again at its statement: the lock must still be held between the look and the statement.
    const atStatement = s.proxy!.arm(/MAX_EXECUTION_TIME/i, 'pause');
    s.proxy!.release('forward');
    await within(10_000, 'the read\'s statement, at the proxy', atStatement);
    assert.equal(await alter(), 'error 1205', 'the ALTER TABLE went through between the read\'s look at the shape and its statement: the read let its table go before the statement');
    s.proxy!.release('forward');
    const answer = await within(30_000, 'the read\'s answer', reply);
    assert.ok(!answer.isError, answer.text.slice(0, 300));
    assert.equal(rowsOf(answer), '[["b"]]');
  } finally {
    s.proxy!.disarm();
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await reply.catch(() => {});
    await other.exec('ALTER TABLE app.t MODIFY ci VARCHAR(20) NOT NULL').catch(() => {});
    await other.end();
    await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'after').catch(() => {});
  }
});

// Fails when: a chosen table's name is trusted: a view put in its place is read without a word, and shows a table init did not choose (M6-54).
test('MY-R4-FRESH-07 (M6-54): a view in place of a chosen table is refused, with a sentence that says it is a view; nothing of the table behind it is shown', async () => {
  await s.db.exec('RENAME TABLE app.t TO app.t_old; CREATE VIEW app.t AS SELECT id, s AS ci, id AS v, id AS w FROM app.secret');
  try {
    for (const sql of ['SELECT * FROM t', 'SELECT id, ci FROM t WHERE id = 7', 'SELECT COUNT(*) AS n FROM t']) {
      const answer = await read(sql);
      assert.ok(answer.isError, `a view was read as the chosen table: ${sql} -> ${answer.text.slice(0, 200)}`);
      assert.doesNotMatch(answer.text, /not chosen/, 'a value of the table behind the view');
      assert.match(answer.text, /\bview\b|base table/i, `the refusal does not say that app.t is a view now: ${answer.text.slice(0, 300)}`);
    }
  } finally {
    await s.db.exec('DROP VIEW app.t; RENAME TABLE app.t_old TO app.t');
  }
  await soonAccepted('SELECT id FROM t WHERE id = 1', '[["1"]]', 'the table back in its place');
});

async function serveStartRefused(env: Record<string, string>, what: string): Promise<string> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  try {
    const out = await serveRefuses(s.projectDir, s.dataDir, s.port, env);
    assert.notEqual(out.code, 0, what);
    return out.stderr + out.stdout;
  } finally {
    await s.db.exec(`ALTER USER '${READER}'@'localhost' WITH MAX_USER_CONNECTIONS 6`);
    await restartServe(s, ENV);
  }
}

// Fails when: the reader's connection limit is fixed at init and never compared: with more permits than it leaves room for, reads cannot connect and the KILL cannot be sent (M6-56, R6b-14).
test('MY-R4-FRESH-08 (M6-56): more read permits than the reader\'s connection limit leaves room for (8 permits, a limit of 6): serve refuses to start, with the --replace advice', async () => {
  assert.equal(await s.db.value(`SELECT CAST(max_user_connections AS CHAR) FROM mysql.user WHERE user = '${READER}' AND host = 'localhost'`), '6', 'init gave the reader 4 + 2');
  const said = await serveStartRefused({ ...ENV, CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '8' }, 'serve started with 8 permits against a reader limit of 6');
  assert.match(said, /--replace/, said.slice(0, 600));
  assert.match(said, /MAX_USER_CONNECTIONS|connection/i, said.slice(0, 600));
});

// Fails when: a limit lowered on the server after init is not seen at serve start.
test('MY-R4-FRESH-09 (M6-56): the reader\'s MAX_USER_CONNECTIONS lowered after init (to 3, under 4 permits plus 2): serve refuses to start, with the --replace advice', async () => {
  await s.db.exec(`ALTER USER '${READER}'@'localhost' WITH MAX_USER_CONNECTIONS 3`);
  const said = await serveStartRefused(ENV, 'serve started with a reader limit of 3 under 4 permits');
  assert.match(said, /--replace/, said.slice(0, 600));
  assert.match(said, /MAX_USER_CONNECTIONS|connection/i, said.slice(0, 600));
});

// Fails when: serve refuses to start because the reader's limit is larger than the permits plus 2 (an installation made by an earlier build holds 16; a file may start serve with fewer permits than init saw). Addendum 2, C5: only a smaller limit is refused.
test('MY-R4-FRESH-12 (C5): a reader limit equal to, or larger than, the permits plus 2 lets serve start: fewer permits than init saw (1 against a limit of 6), and a limit raised to 16', async () => {
  try {
    await restartServe(s, { ...ENV, CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '1' });
    assert.equal(rowsOf(await read('SELECT id FROM t WHERE id = 1')), '[["1"]]', 'serve runs with 1 permit against a reader limit of 6');
    await s.db.exec(`ALTER USER '${READER}'@'localhost' WITH MAX_USER_CONNECTIONS 16`);
    await restartServe(s, ENV);
    assert.equal(rowsOf(await read('SELECT id FROM t WHERE id = 1')), '[["1"]]', 'serve runs with 4 permits against a reader limit of 16');
    await restartServe(s, { ...ENV, CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '14' });
    assert.equal(rowsOf(await read('SELECT id FROM t WHERE id = 1')), '[["1"]]', 'serve runs with 14 permits against a reader limit of 16 (equal to the permits plus 2)');
  } finally {
    await s.db.exec(`ALTER USER '${READER}'@'localhost' WITH MAX_USER_CONNECTIONS 6`);
    await restartServe(s, ENV).catch(async () => {
      await restartServe(s, ENV);
    });
  }
});

// Fails when: init's closing text names only accounts that read other sessions' statements as able to copy a seal; NOTES adds an account that reads chopmark.applied at READ UNCOMMITTED before COMMIT (M6-53).
test('MY-R4-FRESH-10 (M6-53): init\'s closing text names both ways a seal can be copied: other sessions\' statements, and chopmark.applied read before COMMIT (READ UNCOMMITTED)', async () => {
  assert.match(s.initOutput, /performance_schema|general log|statements/i, 'the first way (statement history)');
  assert.match(s.initOutput, /READ[- ]UNCOMMITTED/i, `the second way (NOTES: SELECT on chopmark.applied, at READ UNCOMMITTED, before COMMIT) is not named: ${s.initOutput.slice(-1500)}`);
});

// Fails when: the refusal claims a cause it has not read ("another account with the same user name at another host, the anonymous user, or a grant on every database can give it that"): it read which tables the account can read, not why.
test('MY-R4-FRESH-11 (R4-8): the performance_schema refusal at serve start says what was read and claims no cause', async () => {
  await s.db.exec(`CREATE USER '${READER}'@'%' ACCOUNT LOCK; GRANT SELECT ON performance_schema.events_statements_history TO '${READER}'@'%'`);
  await s.agent.close().catch(() => {});
  await s.server.stop();
  try {
    const out = await serveRefuses(s.projectDir, s.dataDir, s.port, ENV);
    const said = out.stderr + out.stdout;
    assert.notEqual(out.code, 0);
    assert.match(said, /performance_schema\.events_statements_history/, `the table that was read is named: ${said.slice(0, 600)}`);
    assert.doesNotMatch(said, /which init did not give it:|the anonymous user|a grant on every database can give/i, `a cause is claimed that was not read: ${said.slice(0, 800)}`);
    assert.doesNotMatch(said, /another account with the same user name[^.]*can give/i, said.slice(0, 800));
  } finally {
    await s.db.exec(`DROP USER '${READER}'@'%'`);
    await restartServe(s, ENV);
  }
});
