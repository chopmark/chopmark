// Twin of ../stale.test.ts on MySQL (engines plan 8.2 (a): "what differs: none"), with
// MY-LOCK-02. Promise 3, only if unchanged: the write happens only if every column of every
// target row still has the exact text the reviewer saw, and the table's columns and types are
// as they were. Otherwise apply writes nothing and reports stale.
//
// Bugs these catch: an apply that compares only the asked cells, or compares with MySQL's own
// `=` (case- and accent-insensitive in the default collation, so 'Ada' = 'ADA'), or skips the
// shape check, or writes before comparing; a stale change that leaves a marker row; a stale
// reason that does not name what moved.
//
// Assumptions: A2, A9, A12, A13, A16 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { dataLocks, markers, metadataLocks, rowsAsText } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id INT PRIMARY KEY, owner VARCHAR(40) NOT NULL, balance DECIMAL(12,3) NOT NULL, note VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO accounts VALUES (1, 'Ada', 100.000, 'a'), (2, 'Grace', 200.000, 'b'), (3, 'Edsger', 300.000, 'c'), (4, 'Barbara', 400.000, 'd');
CREATE TABLE shape_added (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO shape_added VALUES (1, 'x');
CREATE TABLE shape_typed (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO shape_typed VALUES (1, 'x');
CREATE TABLE shape_locked (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO shape_locked VALUES (1, 'x');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.accounts', 'app.shape_added', 'app.shape_typed', 'app.shape_locked'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
});

after(async () => {
  await s?.stop();
});

async function proposeAndInterfere(table: string, key: string, set: Record<string, string>, interfere: string): Promise<{ id: string; status: any }> {
  const proposal = await s.agent.call('propose', { table, reason: 'A change that will go stale.', operations: [{ key: { id: key }, set }] });
  await s.db.exec(interfere);
  const response = await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  assert.equal(response.status, 303);
  return { id: proposal.change_id, status: await s.agent.call('status', { change_id: proposal.change_id }) };
}

test('stale: another session changes an asked cell after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('app.accounts', '1', { owner: 'Ada L.' }, "UPDATE app.accounts SET owner = 'Ada Lovelace' WHERE id = 1");
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "owner" was "Ada" and is now "Ada Lovelace"/);
  assert.equal((await rowsAsText(s.db, 'app.accounts'))[0]!.owner, 'Ada Lovelace');
  assert.deepEqual(await markers(s.db, id), []);
  // MY-LOCK-02: the record says which row and which cells moved, for the page.
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  const owner = record.columns.findIndex((c: { name: string }) => c.name === 'owner');
  assert.ok(owner > 0);
  assert.deepEqual(record.staleRows, { rows: [{ row: 0, cells: [{ column: owner, now: 'Ada Lovelace' }], moreCells: 0 }], moreRows: 0 });
});

test('stale: another session changes a cell that was not asked; apply writes nothing and reports stale', async () => {
  const beforeRows = await rowsAsText(s.db, 'app.accounts');
  const { id, status } = await proposeAndInterfere('app.accounts', '2', { owner: 'Grace H.' }, 'UPDATE app.accounts SET balance = 200.001 WHERE id = 2');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "balance" was "200\.000" and is now "200\.001"/);
  const afterRows = await rowsAsText(s.db, 'app.accounts');
  assert.equal(afterRows[1]!.owner, beforeRows[1]!.owner);
  assert.equal(afterRows[1]!.balance, '200.001');
  assert.deepEqual(await markers(s.db, id), []);
});

test('stale (MySQL): another session changes an asked cell to a text MySQL\'s collation calls equal (case only); apply compares bytes, writes nothing and reports stale', async () => {
  // utf8mb4_0900_ai_ci, the server's default: 'Barbara' = 'BARBARA' to MySQL, not to Chopmark.
  assert.equal(await s.db.value("SELECT COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'owner'"), 'utf8mb4_0900_ai_ci');
  assert.equal(await s.db.value("SELECT 'Barbara' = 'BARBARA' COLLATE utf8mb4_0900_ai_ci"), '1');
  const { id, status } = await proposeAndInterfere('app.accounts', '4', { note: 'D' }, "UPDATE app.accounts SET owner = 'BARBARA' WHERE id = 4");
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "owner" was "Barbara" and is now "BARBARA"/);
  const row = (await rowsAsText(s.db, 'app.accounts'))[3]!;
  assert.deepEqual([row.owner, row.note], ['BARBARA', 'd']);
  assert.deepEqual(await markers(s.db, id), []);
});

test('stale: a change to the same value text written again by another session is not stale (text, not time, decides)', async () => {
  const { id, status } = await proposeAndInterfere('app.accounts', '3', { note: 'C' }, "UPDATE app.accounts SET note = 'c' WHERE id = 3");
  assert.equal(status.status, 'applied');
  assert.equal((await rowsAsText(s.db, 'app.accounts'))[2]!.note, 'C');
  assert.equal((await markers(s.db, id)).length, 1);
});

test('stale: a column added after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('app.shape_added', '1', { v: 'y' }, 'ALTER TABLE app.shape_added ADD COLUMN extra VARCHAR(10)');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "extra" was added/);
  assert.equal((await rowsAsText(s.db, 'app.shape_added'))[0]!.v, 'x');
  assert.deepEqual(await markers(s.db, id), []);
});

test("stale: a column's type changed after the preview; apply writes nothing and reports stale", async () => {
  const { id, status } = await proposeAndInterfere('app.shape_typed', '1', { v: 'y' }, 'ALTER TABLE app.shape_typed MODIFY COLUMN v VARCHAR(40)');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /column "v" changed type from varchar\(20\) to varchar\(40\)/);
  assert.equal((await rowsAsText(s.db, 'app.shape_typed'))[0]!.v, 'x');
  assert.deepEqual(await markers(s.db, id), []);
});

test('stale: a row deleted after the preview; apply writes nothing and reports stale', async () => {
  const { id, status } = await proposeAndInterfere('app.accounts', '3', { note: 'gone' }, 'DELETE FROM app.accounts WHERE id = 3');
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /no longer exists/);
  assert.deepEqual(await markers(s.db, id), []);
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.deepEqual(record.staleRows, { rows: [{ row: 0, gone: true, cells: [], moreCells: 0 }], moreRows: 0 });
});

test('while an apply runs, the table is locked against ALTER TABLE, so its column check holds until it commits', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.shape_locked', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const holder = await s.mysql.root();
  const alterer = await s.mysql.root();
  try {
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.shape_locked WHERE id = 1 FOR UPDATE');
    // The approve form is in the decision bar's approve mode (design section 26.7).
    const page = await s.browser.open(proposal.change_id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
    await waitFor('the apply to wait on the row lock', async () => (await dataLocks(s.db, WRITER)).some((l) => l.table === 'app.shape_locked' && l.status === 'WAITING'));
    // The apply's transaction holds the table's metadata lock: an ALTER cannot get it.
    const held = await metadataLocks(s.db, 'app.shape_locked');
    assert.ok(held.some((l) => l.user === WRITER && l.status === 'GRANTED' && l.duration === 'TRANSACTION'), JSON.stringify(held));
    await alterer.exec('SET SESSION lock_wait_timeout = 1');
    await assert.rejects(alterer.exec('ALTER TABLE app.shape_locked ADD COLUMN late VARCHAR(10)'), (error: { errno?: number }) => error.errno === 1205);
    await holder.exec('COMMIT');
    assert.equal((await approval).status, 303);
    assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    assert.deepEqual(await rowsAsText(s.db, 'app.shape_locked'), [{ id: '1', v: 'y' }]);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
    await alterer.end();
  }
});
