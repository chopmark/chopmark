// Twin of ../limits.test.ts on MySQL (engines plan 8.2 (a): "none, beyond fixtures"). The
// shape rules of propose (section 3) and the constraint handling of section 5: constraints that
// fail when the change is written, composite keys, one operation per row, the row limit, the
// image size limit, exact primary key texts, the read's row and time limits.
//
// What MySQL changes. InnoDB has no deferred constraints: a unique or foreign key is checked
// at each statement (plan 6.2 row 11, FACT-S-07). And tonight a column that is part of an index
// cannot be updated (plan 6.1, open decision 2), so a unique key can only be met through an
// insert; the update forms of the two unique-key tests are written and skipped until that
// decision. MySQL compares a key loosely: '01', ' 1', '1.0', '1e0' and '+1' all find the row
// whose INT key is 1, and 'X' finds 'x' in the default collation; Chopmark must still say no
// row has exactly that key (plan 6.2 row 17). SLEEP is refused by the read's courtesy check
// (plan 6.6), so the slow read is a large cross join. Sixth round (ruling R3-1, the narrow read):
// a cross join and an operator in WHERE are refused before any connection, and so is a LIMIT above
// readMaxRows; the slow read is now 50 ORed equalities over rows that each hold 2 MB of characters
// utf8mb4_0900_ai_ci ignores (each comparison reads the whole value: about 0.2 s a row, 4 s for
// the table), which MySQL stops between rows; the row-limit case reads without a LIMIT. Eighth
// round (ruling R4-1: one comparison on TEXT and BLOB columns in a read): those 50 equalities are
// refused before any connection; the slow read is one near-miss LIKE over rows of 2,000,000 'a'.
//
// Bugs these catch: a key matched by MySQL's own comparison instead of its exact text; a
// constraint failure reported as stale or as applied; a refusal without the server's message;
// a proposal past the row or image limit kept; a read that returns more than its row limit or
// runs past its time limit, or keeps running on the server after the refusal.
//
// Assumptions: A12, A16, A19, A28, A29, A30, A31 (ASSUMPTIONS.md); A-A5, A-A8 (fragment of group A).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { checksum, markers, rowsAsText, sessionsOf } from './helpers/inspect.ts';
import { refusedBeforeAnyConnection, within } from './helpers/narrow.ts';
import { approve, changeFiles, PASSPHRASE, READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE slots (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL, note VARCHAR(20), CONSTRAINT slots_code_unique UNIQUE (code)) ENGINE=InnoDB;
INSERT INTO slots VALUES (1, 'a', 'x'), (2, 'b', 'x'), (3, 'c', 'x');
CREATE TABLE pairs (a INT, b VARCHAR(10), v VARCHAR(20), n INT, PRIMARY KEY (a, b)) ENGINE=InnoDB;
INSERT INTO pairs VALUES (1, 'x', 'one-x', 1), (1, 'y', 'one-y', 2), (2, 'x', 'two-x', 3);
CREATE TABLE many (id INT PRIMARY KEY, v VARCHAR(10)) ENGINE=InnoDB;
INSERT INTO many (id, v) WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 600) SELECT i, 'v' FROM g;
CREATE TABLE blobs (id INT PRIMARY KEY, body TEXT) ENGINE=InnoDB;
INSERT INTO blobs VALUES (1, REPEAT('x', 30000)), (2, 'small');
CREATE TABLE slow (id INT PRIMARY KEY, body LONGTEXT) ENGINE=InnoDB;
`;

const DECISION_2 = 'waits for open decision 2 (engines plan 10.1): updates of indexed columns';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.slots', 'app.pairs', 'app.many', 'app.blobs', 'app.slow'],
    serveEnv: { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: '20000', CHOPMARK_LIMIT_READ_MAX_ROWS: '100', CHOPMARK_LIMIT_READ_TIMEOUT_MS: '500' },
  });
  await s.db.exec('SET SESSION sql_log_bin = 0');
  // Eighth round (dispute R-9): 2,000,000 characters 'a' a row (they were NUL characters under 50
  // equalities), so that one near-miss LIKE takes about 0.1 s a row (as in read-cancel.test.ts).
  for (let i = 1; i <= 20; i++) await s.db.exec(`INSERT INTO app.slow VALUES (${i}, CONCAT(REPEAT('a', 2000000), 'x'))`);
  await s.db.exec('SET SESSION sql_log_bin = 1');
});

after(async () => {
  await s?.stop();
});

test('unique key that fails when the change is written (MySQL: checked at each statement; tonight through an insert): the change is not applied and says why', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.slots', reason: 'Add slot 4 with code z.', operations: [{ insert: { id: '4', code: 'z', note: 'n' } }] });
  // Another session takes the code for a different row; no reviewed row is touched, so this is not stale.
  await s.db.exec("INSERT INTO app.slots VALUES (5, 'z', 'theirs')");
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'not applied');
  assert.match(status.status_reason, /Duplicate entry 'z' for key 'slots\.slots_code_unique'/);
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.slots')).map((r) => [r.id, r.code]),
    [['1', 'a'], ['2', 'b'], ['3', 'c'], ['5', 'z']],
  );
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});

test('unique key that would fail is caught in the preview and the proposal is refused (MySQL: through an insert)', async () => {
  const records = changeFiles(s.dataDir).length;
  const refusal = await s.agent.refusal('propose', { table: 'app.slots', reason: 'Collide.', operations: [{ insert: { id: '6', code: 'a', note: 'n' } }] });
  assert.match(refusal, /The database refused the change in the preview: Duplicate entry 'a' for key 'slots\.slots_code_unique'/);
  assert.equal(changeFiles(s.dataDir).length, records);
  assert.equal((await rowsAsText(s.db, 'app.slots')).some((r) => r.id === '6'), false);
});

test('deferred constraint that fails at commit time: the change is not applied and says why', { skip: DECISION_2 }, async () => {
  const proposal = await s.agent.call('propose', { table: 'app.slots', reason: 'Give slot 1 code q.', operations: [{ key: { id: '1' }, set: { code: 'q' } }] });
  await s.db.exec("UPDATE app.slots SET code = 'q' WHERE id = 2");
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'not applied');
  assert.match(status.status_reason, /Duplicate entry 'q' for key 'slots\.slots_code_unique'/);
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});

test('deferred constraint that would fail at commit time is caught in the preview and the proposal is refused', { skip: DECISION_2 }, async () => {
  const refusal = await s.agent.refusal('propose', { table: 'app.slots', reason: 'Collide.', operations: [{ key: { id: '3' }, set: { code: 'a' } }] });
  assert.match(refusal, /The database refused the change in the preview: Duplicate entry 'a' for key 'slots\.slots_code_unique'/);
});

test('composite primary key: a change addressed by both key columns applies; a key missing a column is refused', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.pairs', reason: 'Fix one-y.', operations: [{ key: { a: '1', b: 'y' }, set: { v: 'ONE-Y' } }] });
  assert.deepEqual(proposal.rows[0].key, { a: '1', b: 'y' });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  const pairs = await s.db.rows('SELECT a, b, v FROM app.pairs ORDER BY a, b');
  assert.deepEqual(pairs, [['1', 'x', 'one-x'], ['1', 'y', 'ONE-Y'], ['2', 'x', 'two-x']]);
  const refusal = await s.agent.refusal('propose', { table: 'app.pairs', reason: 'Half a key.', operations: [{ key: { a: '1' }, set: { v: 'no' } }] });
  assert.match(refusal, /the key must give every primary key column of app\.pairs: \(a, b\)/);
});

test('two operations on the same row are rejected', async () => {
  const refusal = await s.agent.refusal('propose', {
    table: 'app.pairs',
    reason: 'Twice.',
    operations: [
      { key: { a: '2', b: 'x' }, set: { v: 'first' } },
      { key: { b: 'x', a: '2' }, set: { v: 'second' } },
    ],
  });
  assert.match(refusal, /Two operations name the same row/);
});

test('more than 500 rows are rejected; exactly 500 are accepted', async () => {
  const ops = (n: number) => Array.from({ length: n }, (_, i) => ({ key: { id: String(i + 1) }, set: { v: 'w' } }));
  const refusal = await s.agent.refusal('propose', { table: 'app.many', reason: 'Too many.', operations: ops(501) });
  assert.match(refusal, /A change may touch at most 500 rows; this one has 501 operations/);
  const before = await checksum(s.db, 'app.many');
  const proposal = await s.agent.call('propose', { table: 'app.many', reason: 'Exactly the limit.', operations: ops(500) });
  assert.equal(proposal.counts.rows, 500);
  assert.equal(proposal.rows.length, 500);
  assert.equal(await checksum(s.db, 'app.many'), before, 'the preview wrote nothing');
});

test('image size limit: a change whose before and after images exceed the limit is refused', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'app.blobs', reason: 'Edit the big one.', operations: [{ key: { id: '1' }, set: { body: 'short now' } }] });
  // Design section 15.1, finding 9: the limit is enforced while the rows arrive, so the exact size may not be known.
  assert.match(refusal, /The before and after images of this change are (\d+ bytes, )?more than the limit of 20000/);
  const ok = await s.agent.call('propose', { table: 'app.blobs', reason: 'Edit the small one.', operations: [{ key: { id: '2' }, set: { body: 'tiny' } }] });
  assert.equal(ok.status, 'pending');
});

test('primary keys must be the exact text: "01" does not address the row whose key is 1', async () => {
  const records = changeFiles(s.dataDir).length;
  const refusal = await s.agent.refusal('propose', { table: 'app.slots', reason: 'Loose key.', operations: [{ key: { id: '01' }, set: { note: 'q' } }] });
  assert.match(refusal, /No row of app\.slots has exactly the primary key text \["01"\]/);
  const missing = await s.agent.refusal('propose', { table: 'app.slots', reason: 'No such row.', operations: [{ key: { id: '999' }, set: { note: 'q' } }] });
  assert.match(missing, /No row of app\.slots has exactly the primary key text \["999"\]/);
  assert.equal(changeFiles(s.dataDir).length, records);
});

test('primary keys must be the exact text (MySQL): every text MySQL reads as the same number, and a text equal only under the collation, is refused', async () => {
  // MySQL itself finds row 1 for each of these (FACT-V-03): only the exact text check stops them.
  const loose = [' 1', '1.0', '1e0', '+1', '1 '];
  for (const key of loose) {
    assert.equal(await s.db.value(`SELECT COUNT(*) FROM app.slots WHERE id = '${key}'`), '1', `MySQL finds row 1 for "${key}"`);
  }
  const refused: string[] = [];
  for (const key of loose) {
    const said = await s.agent.refusal('propose', { table: 'app.slots', reason: 'Loose key.', operations: [{ key: { id: key }, set: { note: 'q' } }] });
    assert.match(said, new RegExp(`No row of app\\.slots has exactly the primary key text \\[${JSON.stringify(key).replace(/[.+]/g, '\\$&')}\\]`));
    refused.push(key);
  }
  assert.deepEqual(refused, loose);
  // A key column in the default collation: 'X' is 'x' to MySQL, not to Chopmark.
  assert.equal(await s.db.value("SELECT COUNT(*) FROM app.pairs WHERE a = 1 AND b = 'X'"), '1');
  const caseOnly = await s.agent.refusal('propose', { table: 'app.pairs', reason: 'Loose key.', operations: [{ key: { a: '1', b: 'X' }, set: { v: 'no' } }] });
  assert.match(caseOnly, /No row of app\.pairs has exactly the primary key text \["1","X"\]/);
  assert.equal((await rowsAsText(s.db, 'app.slots'))[0]!.note, 'x', 'nothing was written');
});

test('a value MySQL cannot accept for the column is refused in the preview with the database message', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'app.pairs', reason: 'Bad number.', operations: [{ key: { a: '1', b: 'x' }, set: { n: 'one' } }] });
  assert.match(refusal, /The database refused the change in the preview: Incorrect integer value: 'one' for column 'n' at row 1/);
  // A key MySQL would read as 0 is no row at all, not an error.
  const key = await s.agent.refusal('propose', { table: 'app.pairs', reason: 'Bad key.', operations: [{ key: { a: 'one', b: 'x' }, set: { v: 'no' } }] });
  assert.match(key, /No row of app\.pairs has exactly the primary key text \["one","x"\]/);
});

test('a reason is required, and the reason is one sentence of at most 500 characters', async () => {
  assert.match(await s.agent.refusal('propose', { table: 'app.slots', reason: '  ', operations: [{ key: { id: '3' }, set: { note: 'q' } }] }), /Give one sentence of reason/);
  assert.match(
    await s.agent.refusal('propose', { table: 'app.slots', reason: 'x'.repeat(501), operations: [{ key: { id: '3' }, set: { note: 'q' } }] }),
    /The reason is longer than 500 characters/,
  );
});

// Fails when: a read past readMaxRows returns more rows, does not say it was cut, or a LIMIT above readMaxRows is taken.
test('read has a size limit: past the row limit it returns the first rows and says it was cut', async () => {
  const over = await refusedBeforeAnyConnection(s, 'SELECT id FROM app.many ORDER BY id LIMIT 600', (token) => `SELECT id FROM app.many WHERE v = '${token}'`);
  assert.match(over, /\b100\b|readMaxRows/, `the refusal names the row limit: ${over}`);
  const read = await s.agent.call('read', { sql: 'SELECT id FROM app.many ORDER BY id' });
  assert.equal(read.rows.length, 100);
  assert.equal(read.truncated, true);
  assert.deepEqual(read.rows[0], ['1']);
  assert.deepEqual(read.rows[99], ['100']);
  assert.match(read.note, /Only the first 100 rows are shown/);
});

// Eighth round (dispute R-9; ruling R4-1): all TEXT and BLOB columns of a read together take one
// comparison, so the slow read of 50 ORed equalities on the LONGTEXT column is refused before any
// connection (asserted first). The slow read is now the one comparison in its most expensive form:
// a 16-character "contains" pattern that nearly matches everywhere, over 20 rows of 2,000,000
// characters (about 2 s in all, against a limit of 500 ms; MySQL stops between rows).
test('read has a time limit: a query that runs too long is cancelled', async () => {
  const fifty = `SELECT COUNT(*) AS n FROM app.slow WHERE ${Array.from({ length: 50 }, (_, i) => `body = 'v${i}'`).join(' OR ')}`;
  await refusedBeforeAnyConnection(s, fifty, (token) => `SELECT id FROM app.many WHERE v = '${token}'`, { why: '50 comparisons on a LONGTEXT column (R4-1 leaves one)' });
  const started = Date.now();
  const slow = `SELECT COUNT(*) AS n FROM app.slow WHERE body LIKE '%${'a'.repeat(15)}b%'`;
  const refusal = await within(30_000, 'reply to the slow read', s.agent.refusal('read', { sql: slow }));
  // The server's own MAX_EXECUTION_TIME (Chopmark's hint), or Chopmark's deadline and KILL QUERY (plan 6.6 items 3 and 5).
  assert.match(refusal, /maximum statement execution time exceeded|did not finish within its time limit of 500 ms/);
  assert.ok(Date.now() - started < 10_000, `the read took ${Date.now() - started} ms`);
  // Nothing keeps running on the server for the reader.
  await waitFor('the reader to have no statement running', async () => (await sessionsOf(s.db, READER)).filter((p) => p.command === 'Query' && !/PROCESSLIST/i.test(p.info ?? '')).length === 0, 5_000);
});
