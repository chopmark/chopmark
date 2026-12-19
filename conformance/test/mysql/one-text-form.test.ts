// Twin of ../one-text-form.test.ts on MySQL (engines plan 8.2 (a)), carrying MY-V-05 (strict
// mode holds against a lax server), MY-V-07 (CHAR padding), MY-V-08 (JSON), MY-V-09 (time zones)
// and MY-V-10 (zero dates). Chopmark's single text for a value is the text MySQL's text protocol
// sends (plan 6.2 row 1), read with Chopmark's fixed session settings (plan 6.7): read, the
// preview, the stale check, the after-check, the page and receipts all use this one form.
//
// The whole file runs against a server started lax and in another zone, as many are:
// `--sql-mode=` (no strict mode, no zero-date checks) and `--default-time-zone=+05:30`. So every
// case also shows that Chopmark's own sessions do not inherit the server's defaults.
//
// Bugs these catch: a session that keeps the server's empty sql_mode (VARCHAR silently cut,
// 'abc' into INT stored as 0, zero dates written); TIMESTAMP text in the server's zone instead of
// UTC, or a DATETIME shifted as if it had a zone; CHAR compared or keyed with padding MySQL never
// sends; JSON compared as the agent wrote it rather than as MySQL stored it; an update that
// rewrites a zero date it was not asked to touch, or refuses the row because of it.
//
// Assumptions: A2, A12, A13, A15, A16, A28 (ASSUMPTIONS.md); A-C1, A-C3 (group C notes).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { markers, rowArrays, rowsAsText } from './helpers/inspect.ts';
import { readerSessionDuringRead } from './helpers/narrow.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

// The fixture runs in a session that takes the server's lax sql_mode, so the zero dates go in.
const SCHEMA = `
CREATE TABLE forms (id INT PRIMARY KEY, flag TINYINT(1) NOT NULL, code CHAR(5) NOT NULL, short VARCHAR(3), note VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO forms VALUES (1, 1, 'ab', 'x', 'one'), (2, 0, 'xy', 'y', 'two'), (3, 1, 'zz', 'z', 'three'), (4, 0, 'qq', 'q', 'four'), (5, 0, 'pp', 'p', 'five');
-- utf8mb4_bin is PAD SPACE: MySQL itself matches 'ab ' to 'ab' (the default, utf8mb4_0900_ai_ci, is NO PAD; dispute D8).
CREATE TABLE coded (code CHAR(3) COLLATE utf8mb4_bin PRIMARY KEY, label VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO coded VALUES ('ab', 'first');
CREATE TABLE strict_t (id INT PRIMARY KEY, short VARCHAR(3), n INT, note VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO strict_t VALUES (1, 'abc', 7, 'n');
CREATE TABLE padded (id INT PRIMARY KEY, c CHAR(3), v VARCHAR(3)) ENGINE=InnoDB;
INSERT INTO padded VALUES (1, 'x', 'x'), (2, 'y', 'y');
CREATE TABLE docs (id INT PRIMARY KEY, j JSON, note VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO docs VALUES (1, '{"z": 0}', 'n');
CREATE TABLE zoned (id INT PRIMARY KEY, ts TIMESTAMP(6) NULL, dtm DATETIME(6) NULL, note VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO zoned VALUES (1, '2024-06-01 10:00:00.000000', '2024-06-01 10:00:00.000000', 'n');
CREATE TABLE zero_dates (id INT PRIMARY KEY, d DATE, dt DATETIME, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO zero_dates VALUES (1, '0000-00-00', '0000-00-00 00:00:00', 'a'), (2, '2024-00-10', '2024-02-00 00:00:00', 'b');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    serverArgs: ['--sql-mode=', '--default-time-zone=+05:30'],
    tables: ['app.forms', 'app.coded', 'app.strict_t', 'app.padded', 'app.docs', 'app.zoned', 'app.zero_dates'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
});

after(async () => {
  await s?.stop();
});

function cell(cells: { column: string }[], column: string): any {
  return cells.find((c) => c.column === column);
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('the server is lax and in another zone, as this file needs it', async () => {
  // A fact about the fixture, checked so that the cases below prove what they say; it also
  // makes this file red against a build without MySQL support, whose init fails in before().
  assert.deepEqual(await s.db.rows('SELECT @@global.sql_mode, @@global.time_zone'), [['', '+05:30']]);
  assert.deepEqual(await s.db.rows('SELECT d, dt FROM app.zero_dates ORDER BY id'), [['0000-00-00', '0000-00-00 00:00:00'], ['2024-00-10', '2024-02-00 00:00:00']]);
});

// Sixth round (ruling R3-1, the narrow read): CONCAT is refused before any connection; the cells
// are compared as exact strings, which shows trailing spaces as well as the brackets did.
// Fails when: CHAR comes with its padding, TINYINT(1) as anything but 0 or 1, or the text differs from the owner's.
test('read returns MySQL\'s own text: CHAR comes without trailing spaces, a TINYINT(1) is 0 or 1, the same text the owner\'s session reads', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT flag, code FROM app.forms WHERE id = 1' });
  assert.deepEqual(read.rows, [['1', 'ab']]);
  assert.deepEqual(read.rows, await s.db.rows('SELECT flag, code FROM app.forms WHERE id = 1'), 'the same text the wire carries');
});

test('the preview, the page and the receipt show TINYINT(1) and CHAR in the one form; apply writes what was shown; undo puts it back', async () => {
  // Untouched cells in the page data and on the page.
  const first = await s.agent.call('propose', { table: 'app.forms', reason: 'Change a note.', operations: [{ key: { id: '1' }, set: { note: 'changed' } }] });
  const data = await s.browser.changeJson(first.change_id);
  const untouched = Object.fromEntries(data.rows[0].untouched.map((c: { column: string; before: string }) => [c.column, c.before]));
  assert.deepEqual([untouched.flag, untouched.code, untouched.short], ['1', 'ab', 'x']);
  const page = await s.browser.open(first.change_id);
  assert.match(page.html, /<td class="u(?: lbl)?(?: qc)?" data-col="code" data-kind="unchanged"><span class="cn" aria-hidden="true"><span class="name">code<\/span><\/span><code data-text="">ab<\/code><\/td>/);
  assert.equal((await s.browser.decide(first.change_id, 'reject', PASSPHRASE)).status, 303);

  // Asked texts MySQL stores in its own form are shown as asked-differs, with both texts.
  const proposal = await s.agent.call('propose', {
    table: 'app.forms',
    reason: 'Flip the flag and recode.',
    operations: [{ key: { id: '2' }, set: { flag: '01', code: 'cd ' } }],
  });
  const flag = cell(proposal.rows[0].cells, 'flag');
  const code = cell(proposal.rows[0].cells, 'code');
  assert.deepEqual([flag.type, flag.kind, flag.before, flag.after, flag.asked], ['tinyint(1)', 'asked-differs', '0', '1', '01']);
  assert.deepEqual([code.type, code.kind, code.before, code.after, code.asked], ['char(5)', 'asked-differs', 'xy', 'cd', 'cd ']);
  assert.equal(proposal.counts.stored_differently, 2);
  const shown = await s.browser.open(proposal.change_id);
  assert.match(decodeHtml(shown.html), /Asked for <code data-text="">01<\/code>\. The database stores <code data-text="">1<\/code>\./);

  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const row = (await rowsAsText(s.db, 'app.forms'))[1]!;
  assert.deepEqual([row.flag, row.code], ['1', 'cd']);
  // The receipt's row digest is over the row as read back, in the one form (A15).
  const expected = createHash('sha256').update(JSON.stringify([row.id, row.flag, row.code, row.short, row.note])).digest('hex');
  assert.deepEqual(status.receipt.execution.row_digests, [{ key: { id: '2' }, digest: expected }]);
  assert.equal(status.receipt.execution.transaction_id, '');

  // Undo compares and writes in the same form.
  const undo = await s.agent.call('propose_undo', { change_id: proposal.change_id, reason: 'Put it back.' });
  assert.deepEqual(
    undo.rows[0].cells.map((c: { column: string; before: string; after: string; kind: string }) => [c.column, c.before, c.after, c.kind]),
    [
      ['flag', '1', '0', 'asked'],
      ['code', 'cd', 'xy', 'asked'],
    ],
  );
  assert.equal((await approve(undo.change_id)).status, 'applied');
  const back = (await rowsAsText(s.db, 'app.forms'))[1]!;
  assert.deepEqual([back.flag, back.code], ['0', 'xy']);
});

test('the stale check compares the one form under row locks: the same values written again are not stale; a changed TINYINT or CHAR is, and the reason shows both texts', async () => {
  // Rewriting the same values (a CHAR given with padding MySQL drops) changes no text: not stale.
  const same = await s.agent.call('propose', { table: 'app.forms', reason: 'Note row 3.', operations: [{ key: { id: '3' }, set: { note: 'x' } }] });
  await s.db.exec("UPDATE app.forms SET flag = 1, code = 'zz   ' WHERE id = 3");
  assert.equal((await approve(same.change_id)).status, 'applied');

  const flipped = await s.agent.call('propose', { table: 'app.forms', reason: 'Note row 4.', operations: [{ key: { id: '4' }, set: { note: 'y' } }] });
  await s.db.exec('UPDATE app.forms SET flag = 1 WHERE id = 4');
  const stale = await approve(flipped.change_id);
  assert.equal(stale.status, 'stale');
  assert.match(stale.status_reason, /column "flag" was "0" and is now "1"/);

  const recoded = await s.agent.call('propose', { table: 'app.forms', reason: 'Note row 4 again.', operations: [{ key: { id: '4' }, set: { note: 'z' } }] });
  await s.db.exec("UPDATE app.forms SET code = 'qr' WHERE id = 4");
  const stale2 = await approve(recoded.change_id);
  assert.equal(stale2.status, 'stale');
  assert.match(stale2.status_reason, /column "code" was "qq" and is now "qr"/);
  assert.equal((await rowsAsText(s.db, 'app.forms'))[3]!.note, 'four', 'nothing was written');
  assert.deepEqual(await markers(s.db, recoded.change_id), []);
});

test('a CHAR(n) primary key is given as MySQL shows it, without padding; the padded text is no row of the table', async () => {
  // PAD SPACE collations make 'ab ' = 'ab' to MySQL; Chopmark checks the key it read back is the
  // reviewed key exactly (plan 6.2 row 17), so the padded key names no row.
  assert.equal(await s.db.value("SELECT COUNT(*) FROM app.coded WHERE code = 'ab '"), '1', 'MySQL itself matches the padded text');
  const refusal = await s.agent.refusal('propose', { table: 'app.coded', reason: 'Relabel.', operations: [{ key: { code: 'ab ' }, set: { label: 'second' } }] });
  assert.match(refusal, /No row of app\.coded has exactly the primary key text \["ab "\]/);
  assert.doesNotMatch(refusal, /Illegal mix of collations/);
  const proposal = await s.agent.call('propose', { table: 'app.coded', reason: 'Relabel.', operations: [{ key: { code: 'ab' }, set: { label: 'second' } }] });
  assert.deepEqual(proposal.rows[0].key, { code: 'ab' });
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'app.coded', 'code'), [{ code: 'ab', label: 'second' }]);
});

test('MY-V-05: strict mode holds against a lax server: a text too long for VARCHAR(3) and \'abc\' into INT are refused, never cut or turned into 0', async () => {
  const before = await rowArrays(s.db, 'app.strict_t');
  // What the server itself would do in a session that keeps its defaults.
  const lax = await s.mysql.root('app');
  try {
    await lax.exec('START TRANSACTION');
    await lax.exec("UPDATE app.strict_t SET short = 'abcd', n = 'abc' WHERE id = 1");
    assert.deepEqual(await lax.rows('SELECT short, n FROM app.strict_t WHERE id = 1'), [['abc', '0']], 'the lax server cuts and zeroes');
    await lax.exec('ROLLBACK');
  } finally {
    await lax.end();
  }
  const tooLong = await s.agent.refusal('propose', { table: 'app.strict_t', reason: 'Too long.', operations: [{ key: { id: '1' }, set: { short: 'abcd' } }] });
  assert.match(tooLong, /^The database refused the change in the preview: Data too long for column 'short' at row 1/);
  const notANumber = await s.agent.refusal('propose', { table: 'app.strict_t', reason: 'Not a number.', operations: [{ key: { id: '1' }, set: { n: 'abc' } }] });
  assert.match(notANumber, /^The database refused the change in the preview: Incorrect integer value: 'abc' for column 'n' at row 1/);
  assert.deepEqual(await rowArrays(s.db, 'app.strict_t'), before, 'nothing was written');
  assert.ok(!changeFiles(s.dataDir).some((c) => c.table.name === 'strict_t'), 'no change was made');
});

test('MY-V-07: CHAR padding: "ab " into CHAR(3) is asked, but stored differently as "ab"; spaces past the length are dropped by MySQL; VARCHAR keeps what fits', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.padded',
    reason: 'Trailing spaces.',
    operations: [
      { key: { id: '1' }, set: { c: 'ab ', v: 'ab   ' } },
      { key: { id: '2' }, set: { c: 'a     ' } },
    ],
  });
  assert.deepEqual(
    proposal.rows.map((r: any) => r.cells.map((c: any) => [c.column, c.kind, c.before, c.after, c.asked])),
    [
      [
        ['c', 'asked-differs', 'x', 'ab', 'ab '],
        ['v', 'asked-differs', 'x', 'ab ', 'ab   '],
      ],
      [['c', 'asked-differs', 'y', 'a', 'a     ']],
    ],
  );
  assert.equal(proposal.counts.stored_differently, 3);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await s.db.rows("SELECT id, c, CONCAT('[', v, ']') FROM app.padded ORDER BY id"), [['1', 'ab', '[ab ]'], ['2', 'a', '[y]']]);
});

test('MY-V-08: JSON: the after image is MySQL\'s normalised text, apply writes it, the read back equals it; writing that text again gives the same text', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.docs', reason: 'New document.', operations: [{ key: { id: '1' }, set: { j: '{"b":1,"a":2,  "a": 3, "big": 9007199254740993, "dec": 1.10}' } }] });
  const j = cell(proposal.rows[0].cells, 'j');
  assert.deepEqual(
    [j.type, j.kind, j.before, j.after],
    ['json', 'asked-differs', '{"z": 0}', '{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}'],
  );
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(await s.db.value('SELECT j FROM app.docs WHERE id = 1'), '{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}');
  const again = await s.agent.call('propose', { table: 'app.docs', reason: 'Same document.', operations: [{ key: { id: '1' }, set: { j: '{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}', note: 'm' } }] });
  const j2 = cell(again.rows[0].cells, 'j');
  assert.deepEqual([j2.kind, j2.before, j2.after], ['asked', '{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}', '{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}']);
  assert.equal((await approve(again.change_id)).status, 'applied');
  assert.deepEqual(await s.db.rows('SELECT j, note FROM app.docs WHERE id = 1'), [['{"a": 3, "b": 1, "big": 9007199254740993, "dec": 1.1}', 'm']]);
});

test('MY-V-09: time zones: on a server in +05:30, read, the preview and the record hold UTC text for TIMESTAMP, DATETIME is never shifted, and the owner at +00:00 reads the same text after apply', async () => {
  // Sixth round: `@@session.time_zone` is refused by the narrow read; the reader's zone is read from
  // outside while a read waits on the table (helpers/narrow.ts). The TIMESTAMP's text is UTC
  // (a session in +05:30 would show 15:30).
  const read = await s.agent.call('read', { sql: 'SELECT ts, dtm FROM app.zoned WHERE id = 1' });
  assert.deepEqual(read.rows, [['2024-06-01 10:00:00.000000', '2024-06-01 10:00:00.000000']]);
  const { variables } = await readerSessionDuringRead(s, 'app.zoned', 'SELECT ts FROM zoned WHERE id = 1', ['time_zone']);
  assert.deepEqual(variables, { time_zone: '+00:00' });
  const proposal = await s.agent.call('propose', {
    table: 'app.zoned',
    reason: 'Two hours later.',
    operations: [{ key: { id: '1' }, set: { ts: '2024-06-01 12:00:00', dtm: '2024-06-01 12:00:00' } }],
  });
  assert.deepEqual(
    proposal.rows[0].cells.map((c: any) => [c.column, c.type, c.before, c.after, c.kind]),
    [
      ['ts', 'timestamp(6)', '2024-06-01 10:00:00.000000', '2024-06-01 12:00:00.000000', 'asked-differs'],
      ['dtm', 'datetime(6)', '2024-06-01 10:00:00.000000', '2024-06-01 12:00:00.000000', 'asked-differs'],
    ],
  );
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  const tsAt = record.columns.findIndex((c: { name: string }) => c.name === 'ts');
  assert.equal(record.rows[0].after[tsAt], '2024-06-01 12:00:00.000000');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await s.db.rows('SELECT ts, dtm FROM app.zoned WHERE id = 1'), [['2024-06-01 12:00:00.000000', '2024-06-01 12:00:00.000000']]);
  // A session in the server's own zone sees the TIMESTAMP moved by the offset, and the DATETIME as it is.
  const local = await s.mysql.root('app');
  try {
    await local.exec("SET time_zone = '+05:30'");
    assert.deepEqual(await local.rows('SELECT ts, dtm FROM app.zoned WHERE id = 1'), [['2024-06-01 17:30:00.000000', '2024-06-01 12:00:00.000000']]);
  } finally {
    await local.end();
  }
});

test('MY-V-10: zero dates: a row with 0000-00-00 stored under a lax sql_mode is read and left alone by an update of another column; an insert of a zero date is refused', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT id, d, dt FROM app.zero_dates ORDER BY id' });
  assert.deepEqual(read.rows, [['1', '0000-00-00', '0000-00-00 00:00:00'], ['2', '2024-00-10', '2024-02-00 00:00:00']]);
  const proposal = await s.agent.call('propose', {
    table: 'app.zero_dates',
    reason: 'Relabel both.',
    operations: [
      { key: { id: '1' }, set: { v: 'A' } },
      { key: { id: '2' }, set: { v: 'B' } },
    ],
  });
  const data = await s.browser.changeJson(proposal.change_id);
  assert.deepEqual(
    data.rows.map((r: any) => r.untouched.map((c: any) => [c.column, c.before])),
    [
      // Every column the change leaves as it is, the key included, as on Postgres (dispute D3).
      [['id', '1'], ['d', '0000-00-00'], ['dt', '0000-00-00 00:00:00']],
      [['id', '2'], ['d', '2024-00-10'], ['dt', '2024-02-00 00:00:00']],
    ],
  );
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(await s.db.rows('SELECT id, d, dt, v FROM app.zero_dates ORDER BY id'), [
    ['1', '0000-00-00', '0000-00-00 00:00:00', 'A'],
    ['2', '2024-00-10', '2024-02-00 00:00:00', 'B'],
  ]);
  const refused = await s.agent.refusal('propose', { table: 'app.zero_dates', reason: 'A zero date.', operations: [{ insert: { id: '3', d: '0000-00-00', dt: null, v: 'c' } }] });
  assert.match(refused, /^The database refused the change in the preview: Incorrect date value: '0000-00-00' for column 'd' at row 1/);
  const inDate = await s.agent.refusal('propose', { table: 'app.zero_dates', reason: 'A zero in a date.', operations: [{ insert: { id: '4', d: '2024-00-10', dt: null, v: 'd' } }] });
  assert.match(inDate, /^The database refused the change in the preview: Incorrect date value: '2024-00-10' for column 'd' at row 1/);
  assert.deepEqual((await s.db.rows('SELECT id FROM app.zero_dates ORDER BY id')).map((r) => r[0]), ['1', '2']);
});
