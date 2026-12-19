// Session settings fixed on every MySQL connection (engines plan 6.7, 6.2 rows 4, 12, 29, 39;
// 8.2 MY-SET-01), and a case of T2's own, MY-SET-03: what the server hands a new session before
// Chopmark speaks. Any account may set its own session values, and a session starts from the
// server's globals, and from init_connect, which the server runs for every account without
// CONNECTION_ADMIN (Chopmark's two accounts). The server here is made hostile before init runs,
// so init's own connection meets it too:
//   sql_mode ''                  (no strict mode: VARCHAR silently cut)
//   time_zone '+05:30'           (TIMESTAMP text shifted)
//   character_set_results latin1 (4-byte characters lost)
//   sql_select_limit 1           (every SELECT cut to one row)
//   foreign_key_checks 0         (a key violation accepted)
//   autocommit 0                 (a write left uncommitted on the connection)
//   explicit_defaults_for_timestamp OFF (NULL into a NOT NULL TIMESTAMP stores the time)
//   innodb_lock_wait_timeout 1000, lock_wait_timeout 31536000 (lock waits without end)
// MY-SET-02 (the settings check refuses each variable at a wrong value, by name) is a Rust unit
// test for the adapter's builder; it is not in this suite.
//
// Bugs these catch: a connection that trusts the server's defaults for any of the above: images
// cut to one row, so an apply compares or writes less than the person saw; a key violation
// previewed as fine; text in the wrong zone or character set; a commit never sent, or sent by
// the server's choice; an apply or preview that waits for a lock for hours; a session that
// starts inside a transaction someone else opened (init_connect), so Chopmark's own START
// TRANSACTION commits it implicitly, or Chopmark's statements run inside it.
//
// Assumptions: A2, A16, A17, A28 (ASSUMPTIONS.md); A-C1, A-C8, A-C11, A-C13 (group C notes).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hexText, openTransactions, rowArrays } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { readerSessionDuringRead } from './helpers/narrow.ts';
import { changeFiles, PASSPHRASE, READER, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const LOCKED_REASON = 'The rows or this change were locked by another session (';
const FIXED_SQL_MODE_READ = 'NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const HOSTILE = `
SET GLOBAL sql_mode = '';
SET GLOBAL time_zone = '+05:30';
SET GLOBAL character_set_results = latin1;
SET GLOBAL sql_select_limit = 1;
SET GLOBAL foreign_key_checks = 0;
SET GLOBAL autocommit = 0;
SET GLOBAL explicit_defaults_for_timestamp = OFF;
SET GLOBAL innodb_lock_wait_timeout = 1000;
SET GLOBAL lock_wait_timeout = 31536000;
`;

const SCHEMA = `
CREATE TABLE many (id INT PRIMARY KEY, v VARCHAR(10), note VARCHAR(30)) ENGINE=InnoDB;
INSERT INTO many VALUES (1, 'a', 'one'), (2, 'b', 'two'), (3, 'c', 'three');
CREATE TABLE parent (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO parent VALUES (1, 'p');
CREATE TABLE child (id INT PRIMARY KEY, parent_id INT, note VARCHAR(10), FOREIGN KEY (parent_id) REFERENCES parent (id)) ENGINE=InnoDB;
INSERT INTO child VALUES (1, 1, 'c');
CREATE TABLE stamps (
  id INT PRIMARY KEY,
  ts TIMESTAMP(6) NOT NULL DEFAULT '2000-01-01 00:00:00',
  made TIMESTAMP(6) NULL DEFAULT CURRENT_TIMESTAMP(6),
  txt VARCHAR(40),
  short VARCHAR(3)
) ENGINE=InnoDB;
INSERT INTO stamps VALUES (1, '2024-06-01 10:00:00', NULL, 'Zürich 😀', 'abc');
CREATE TABLE locked (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO locked VALUES (1, 'a'), (2, 'b');
`;

let s: MysqlScenario;

/** A root connection of the test's own, with sane session values whatever the server's globals. */
async function owner(): Promise<TextConnection> {
  const c = await s.mysql.root('app');
  await sane(c);
  return c;
}

async function sane(c: TextConnection): Promise<void> {
  await c.exec(
    "SET SESSION autocommit = 1, sql_select_limit = 18446744073709551615, foreign_key_checks = 1, explicit_defaults_for_timestamp = ON, innodb_lock_wait_timeout = 50, lock_wait_timeout = 600, sql_mode = 'STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', time_zone = '+00:00', character_set_results = utf8mb4",
  );
}

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: HOSTILE,
    tables: ['app.many', 'app.parent', 'app.child', 'app.stamps', 'app.locked'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '2000' },
  });
  await sane(s.db);
});

after(async () => {
  await s?.db.exec("SET GLOBAL init_connect = ''").catch(() => {});
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('MY-SET-01: the server\'s globals are hostile, as this file needs them, and a new session takes them', async () => {
  assert.deepEqual(
    await s.db.rows(
      'SELECT @@global.sql_mode, @@global.time_zone, @@global.character_set_results, @@global.sql_select_limit, @@global.foreign_key_checks, @@global.autocommit, @@global.explicit_defaults_for_timestamp, @@global.innodb_lock_wait_timeout, @@global.lock_wait_timeout',
    ),
    [['', '+05:30', 'latin1', '1', '0', '0', '0', '1000', '31536000']],
  );
  const fresh = await s.mysql.connect({ user: 'root' });
  try {
    assert.deepEqual(await fresh.rows('SELECT @@session.sql_select_limit, @@session.foreign_key_checks, @@session.autocommit'), [['1', '0', '0']]);
  } finally {
    await fresh.end();
  }
});

test('MY-SET-01: sql_select_limit=1 and autocommit=0 are not Chopmark\'s: a three-row change shows three rows, read returns three rows, and the apply is committed', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT id, v FROM app.many ORDER BY id' });
  assert.deepEqual(read.rows, [['1', 'a'], ['2', 'b'], ['3', 'c']]);
  assert.equal(read.truncated, false);
  const proposal = await s.agent.call('propose', {
    table: 'app.many',
    reason: 'Rename all three.',
    operations: [
      { key: { id: '1' }, set: { v: 'A' } },
      { key: { id: '2' }, set: { v: 'B' } },
      { key: { id: '3' }, set: { v: 'C' } },
    ],
  });
  assert.equal(proposal.counts.rows, 3);
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.deepEqual(record.rows.map((r: any) => r.before), [['1', 'a', 'one'], ['2', 'b', 'two'], ['3', 'c', 'three']]);
  assert.deepEqual(await openTransactions(s.db, WRITER), [], 'the preview left no transaction open');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(status.receipt.execution.row_digests.length, 3);
  // Committed: a new session of the test's own sees it, and Chopmark holds nothing open.
  const other = await owner();
  try {
    assert.deepEqual(await rowArrays(other, 'app.many'), [['1', 'A', 'one'], ['2', 'B', 'two'], ['3', 'C', 'three']]);
  } finally {
    await other.end();
  }
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
  assert.deepEqual(await openTransactions(s.db, READER), []);
});

test('MY-SET-01: foreign_key_checks=0 is not Chopmark\'s: an insert whose parent row does not exist is refused by its own INSERT in the preview', async () => {
  const said = await s.agent.refusal('propose', { table: 'app.child', reason: 'An orphan.', operations: [{ insert: { id: '2', parent_id: '99', note: 'x' } }] });
  assert.match(said, /^The database refused the change in the preview: Cannot add or update a child row: a foreign key constraint fails/);
  assert.deepEqual(await rowArrays(s.db, 'app.child'), [['1', '1', 'c']]);
  const proposal = await s.agent.call('propose', { table: 'app.child', reason: 'A child of row 1.', operations: [{ insert: { id: '3', parent_id: '1', note: 'y' } }] });
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(await rowArrays(s.db, 'app.child'), [['1', '1', 'c'], ['3', '1', 'y']]);
});

test('MY-SET-01: time_zone=+05:30 and character_set_results=latin1 are not Chopmark\'s: TIMESTAMP text is UTC, a 4-byte character arrives whole, an insert\'s time default is UTC', async () => {
  // Sixth round (ruling R3-1, the narrow read): `@@session` variables are refused before any
  // connection; the reader's session values are read from outside while a read waits on the
  // table (helpers/narrow.ts, readerSessionDuringRead).
  const read = await s.agent.call('read', { sql: 'SELECT ts, txt FROM app.stamps WHERE id = 1' });
  assert.deepEqual(read.rows, [['2024-06-01 10:00:00.000000', 'Zürich 😀']]);
  const { variables } = await readerSessionDuringRead(s, 'app.stamps', 'SELECT ts FROM stamps WHERE id = 1', ['time_zone', 'character_set_results', 'sql_mode']);
  assert.deepEqual(variables, { time_zone: '+00:00', character_set_results: 'utf8mb4', sql_mode: FIXED_SQL_MODE_READ });
  const proposal = await s.agent.call('propose', { table: 'app.stamps', reason: 'Add one.', operations: [{ insert: { id: '2', txt: 'Zoë 😀', short: 'x' } }] });
  const cells: Record<string, any> = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
  assert.deepEqual([cells.ts.filled, cells.ts.after], ['default', '2000-01-01 00:00:00.000000']);
  assert.equal(cells.made.filled, 'time');
  assert.match(cells.made.after, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{6}$/);
  assert.ok(Math.abs(Date.parse(cells.made.after.replace(' ', 'T') + 'Z') - Date.now()) < 120_000, `made ${cells.made.after} is not UTC now`);
  assert.equal(cells.txt.after, 'Zoë 😀');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual((await rowArrays(s.db, 'app.stamps'))[1], ['2', '2000-01-01 00:00:00.000000', cells.made.after, 'Zoë 😀', 'x']);
});

test('MY-SET-01: sql_mode=\'\' and explicit_defaults_for_timestamp=OFF are not Chopmark\'s: a text too long is refused; NULL into a NOT NULL TIMESTAMP is refused, not stamped with the time', async () => {
  const tooLong = await s.agent.refusal('propose', { table: 'app.stamps', reason: 'Too long.', operations: [{ key: { id: '1' }, set: { short: 'abcd' } }] });
  assert.match(tooLong, /^The database refused the change in the preview: Data too long for column 'short' at row 1/);
  const nullStamp = await s.agent.refusal('propose', { table: 'app.stamps', reason: 'A null time.', operations: [{ insert: { id: '9', ts: null, txt: 'n', short: 'n' } }] });
  assert.match(nullStamp, /^The database refused the change in the preview: Column 'ts' cannot be null/);
  assert.deepEqual((await s.db.rows('SELECT id, short FROM app.stamps ORDER BY id')).map((r) => r.join(':')), ['1:abc', '2:x']);
});

test('MY-SET-01: innodb_lock_wait_timeout=1000 and lock_wait_timeout=31536000 are not Chopmark\'s: an apply waiting on a row lock ends not applied within lockTimeoutMs; a preview waiting on a table lock ends as soon', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.locked', reason: 'Change row 1.', operations: [{ key: { id: '1' }, set: { v: 'x' } }] });
  const holder = await owner();
  try {
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.locked WHERE id = 1 FOR UPDATE');
    const started = Date.now();
    const status = await approve(proposal.change_id);
    const took = Date.now() - started;
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.ok(status.status_reason.startsWith(LOCKED_REASON), status.status_reason);
    assert.ok(took < 15_000, `the apply waited ${took} ms for a lock, with lockTimeoutMs 2000`);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
  }
  assert.deepEqual(await rowArrays(s.db, 'app.locked'), [['1', 'a'], ['2', 'b']]);
  // A metadata lock: LOCK TABLES ... WRITE holds the table; the preview's first statement waits on it.
  const tableHolder = await owner();
  try {
    await tableHolder.exec('LOCK TABLES app.locked WRITE');
    const started = Date.now();
    const answer = await s.agent.raw('propose', { table: 'app.locked', reason: 'Change row 2.', operations: [{ key: { id: '2' }, set: { v: 'y' } }] });
    const took = Date.now() - started;
    assert.ok(answer.isError, answer.text.slice(0, 300));
    assert.match(answer.text, /locked by another session/);
    assert.ok(took < 15_000, `the preview waited ${took} ms for the table, with lockTimeoutMs 2000`);
  } finally {
    await tableHolder.exec('UNLOCK TABLES').catch(() => {});
    await tableHolder.end();
  }
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
});

test('MY-SET-03: an init_connect that sets session values (lax sql_mode, another zone, one-row selects, no key checks, latin1, no autocommit) changes nothing Chopmark does', async () => {
  await s.db.exec(
    `SET GLOBAL init_connect = ${hexText("SET SESSION sql_mode = '', time_zone = '+05:30', sql_select_limit = 1, foreign_key_checks = 0, character_set_results = latin1, autocommit = 0")}`,
  );
  try {
    // Sixth round: the session values are read from outside, as in MY-SET-01 above.
    const read = await s.agent.call('read', { sql: 'SELECT id, txt, ts FROM app.stamps ORDER BY id' });
    assert.equal(read.rows.length, 2);
    assert.deepEqual(read.rows[0], ['1', 'Zürich 😀', '2024-06-01 10:00:00.000000']);
    const { variables } = await readerSessionDuringRead(s, 'app.stamps', 'SELECT id FROM stamps WHERE id = 1', ['time_zone', 'sql_select_limit', 'foreign_key_checks', 'sql_mode', 'character_set_results']);
    assert.deepEqual(variables, { time_zone: '+00:00', sql_select_limit: '18446744073709551615', foreign_key_checks: 'ON', sql_mode: FIXED_SQL_MODE_READ, character_set_results: 'utf8mb4' });
    const proposal = await s.agent.call('propose', {
      table: 'app.many',
      reason: 'Notes for all three.',
      operations: [
        { key: { id: '1' }, set: { note: 'uno' } },
        { key: { id: '2' }, set: { note: 'dos' } },
        { key: { id: '3' }, set: { note: 'tres' } },
      ],
    });
    assert.equal(proposal.counts.rows, 3);
    const orphan = await s.agent.refusal('propose', { table: 'app.child', reason: 'An orphan.', operations: [{ insert: { id: '4', parent_id: '98', note: 'x' } }] });
    assert.match(orphan, /^The database refused the change in the preview: Cannot add or update a child row/);
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'applied', status.status_reason);
    assert.deepEqual(await rowArrays(s.db, 'app.many'), [['1', 'A', 'uno'], ['2', 'B', 'dos'], ['3', 'C', 'tres']]);
    assert.deepEqual(await openTransactions(s.db, WRITER), []);
  } finally {
    await s.db.exec("SET GLOBAL init_connect = ''");
  }
});

test('MY-SET-03: an init_connect that opens a transaction: Chopmark never works inside a transaction it did not open; propose and read are refused, nothing is written or left open', async () => {
  const filesBefore = changeFiles(s.dataDir).length;
  await s.db.exec(`SET GLOBAL init_connect = ${hexText('START TRANSACTION')}`);
  try {
    const proposed = await s.agent.raw('propose', { table: 'app.locked', reason: 'Change row 2.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] });
    assert.ok(proposed.isError, proposed.text.slice(0, 300));
    assert.match(proposed.text, /MySQL opened a transaction on Chopmark's new connection before Chopmark sent anything/);
    const read = await s.agent.raw('read', { sql: 'SELECT id, v FROM app.locked ORDER BY id' });
    assert.ok(read.isError, read.text.slice(0, 300));
    assert.match(read.text, /MySQL opened a transaction on Chopmark's new connection before Chopmark sent anything/);
    assert.equal(changeFiles(s.dataDir).length, filesBefore, 'nothing was proposed');
    assert.deepEqual(await openTransactions(s.db, WRITER), []);
    assert.deepEqual(await openTransactions(s.db, READER), []);
  } finally {
    await s.db.exec("SET GLOBAL init_connect = ''");
  }
  assert.deepEqual(await rowArrays(s.db, 'app.locked'), [['1', 'a'], ['2', 'b']]);
  // Without it, the same change is proposed and applied.
  const proposal = await s.agent.call('propose', { table: 'app.locked', reason: 'Change row 2.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] });
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(await rowArrays(s.db, 'app.locked'), [['1', 'a'], ['2', 'z']]);
});
