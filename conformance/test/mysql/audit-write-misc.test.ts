// Audit M2: findings M2-5 and M2-6 (low), and notes M2-11 and M2-16.
//
// M2-5: an insert into a table whose primary key is a STORED generated column previewed
// another row (the existing row with key 0) as the inserted one: the key of a column the agent
// did not give was taken from LAST_INSERT_ID(), which is 0 without AUTO_INCREMENT.
// M2-6: the durability check did not look at sync_binlog. With the binary log on and
// sync_binlog not 1, a crash of the machine right after a commit can lose the binary log's
// record of it, and InnoDB then rolls the transaction back when MySQL starts: an "applied"
// becomes false. With the binary log off, InnoDB's own log decides, and sync_binlog does not
// matter.
// M2-11: apply read the marker tables' shape before it held their metadata lock.
// M2-16: insert_id was not fixed, so a server's init_connect could choose the number an
// insert's preview takes, while the page calls it the next number of the table's counter.
// It cannot be fixed (any value set, 0 included, is the number the next insert takes), so
// an insert's preview refuses a session where it is set.
//
// Bugs these catch: a key read from LAST_INSERT_ID() for a column that is not AUTO_INCREMENT;
// a durability check that knows only innodb_flush_log_at_trx_commit; a marker table checked
// before it is locked; a session that keeps a server's insert_id.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generalLogOf, queriesOfThread, rowArrays } from './helpers/inspect.ts';
import { approve, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE gpk (a INT NOT NULL, b INT NOT NULL, g INT AS (a + b) STORED PRIMARY KEY, note VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO gpk (a, b, note) VALUES (0, 0, 'existing-zero');
CREATE TABLE notes (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES (1, 'one'), (2, 'two'), (3, 'three'), (4, 'four'), (5, 'five');
CREATE TABLE seq (id INT AUTO_INCREMENT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO seq (label) VALUES ('a'), ('b'), ('c');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.gpk', 'app.notes', 'app.seq'] });
});

after(async () => {
  await s?.stop();
});

test('M2-5 (auditor s3): rows cannot be inserted into a table whose primary key is a generated column; describe and propose say why, and no other row is shown as the new one', async () => {
  const described = await s.agent.call('describe', {});
  const gpk = described.tables.find((t: any) => t.table === 'app.gpk');
  assert.equal(gpk.actions.insert.possible, false, JSON.stringify(gpk.actions.insert));
  assert.ok(
    (gpk.actions.insert.reasons as string[]).includes(
      'the primary key includes column g, which MySQL generates, so Chopmark cannot tell which row an insert made; inserting into this table is not supported in this release',
    ),
    JSON.stringify(gpk.actions.insert.reasons),
  );
  const answer = await s.agent.raw('propose', { table: 'app.gpk', reason: 'Add a row.', operations: [{ insert: { a: '1', b: '2', note: 'new-row' } }] });
  assert.ok(answer.isError, `propose was not refused: ${answer.text.slice(0, 600)}`);
  assert.match(answer.text, /^Rows cannot be inserted into app\.gpk: .*the primary key includes column g, which MySQL generates/);
  assert.deepEqual(await rowArrays(s.db, 'app.gpk', 'g'), [['0', '0', '0', 'existing-zero']]);
});

test('M2-6: with the binary log on and sync_binlog = 0, propose and apply refuse, naming it; set back to 1, the change applies', async () => {
  assert.equal(await s.db.value('SELECT @@global.log_bin'), '1');
  const pending = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel note 1.', operations: [{ key: { id: '1' }, set: { label: 'uno' } }] });
  await s.db.exec('SET GLOBAL sync_binlog = 0');
  try {
    const refused = await s.agent.refusal('propose', { table: 'app.notes', reason: 'Relabel note 2.', operations: [{ key: { id: '2' }, set: { label: 'dos' } }] });
    assert.match(refused, /sync_binlog = 0, not 1, while its binary log is on/);
    const st = await approve(s, pending.change_id);
    assert.equal(st.status, 'not applied', st.status_reason);
    assert.match(st.status_reason, /sync_binlog = 0, not 1, while its binary log is on, so a crash of the machine could lose the record of a commit MySQL confirmed/);
    assert.match(st.status_reason, /SET PERSIST sync_binlog = 1/);
    assert.deepEqual((await rowArrays(s.db, 'app.notes'))[0], ['1', 'one']);
  } finally {
    await s.db.exec('SET GLOBAL sync_binlog = 1');
  }
  const again = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel note 1.', operations: [{ key: { id: '1' }, set: { label: 'uno' } }] });
  const st = await approve(s, again.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
});

test('M2-11: apply locks the marker tables (its first statements after the table\'s touch) before it reads their shape from the catalog', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel note 3.', operations: [{ key: { id: '3' }, set: { label: 'tres' } }] });
  const st = await approve(s, proposal.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  const log = await generalLogOf(s.db, WRITER);
  // Chopmark writes every value in hex: the change id is found as its hex.
  const idHex = Buffer.from(proposal.change_id, 'utf8').toString('hex');
  const thread = log.find((e) => e.command === 'Query' && e.argument.includes(idHex) && /INSERT INTO `chopmark`\.`applied`/.test(e.argument))?.thread;
  assert.ok(thread, 'the apply\'s marker insert is in the writer\'s general log');
  const queries = queriesOfThread(log, thread);
  const begun = queries.findIndex((q) => /^START TRANSACTION/.test(q));
  const touched = queries.findIndex((q, i) => i > begun && /^SELECT 1 FROM `chopmark`\.`applied` WHERE FALSE/.test(q));
  // The catalog read of chopmark.applied names it in hex: 'applied' is 6170706c696564.
  const shapeRead = queries.findIndex((q, i) => i > begun && /information_schema\.TABLES/.test(q) && q.includes("X'6170706c696564'"));
  assert.ok(begun >= 0 && shapeRead > begun, JSON.stringify(queries.slice(0, 20)));
  assert.ok(touched > begun && touched < shapeRead, `the marker table's shape is read before it is locked: ${JSON.stringify(queries.slice(begun, shapeRead + 1))}`);
});

test('M2-16: a server whose init_connect sets insert_id cannot choose the number an insert\'s preview takes: the preview is refused, naming it; without it, the number is the next of the table\'s counter, as the page says', async () => {
  await s.db.exec("SET GLOBAL init_connect = 'SET insert_id = 9000'");
  try {
    const answer = await s.agent.raw('propose', { table: 'app.seq', reason: 'Add a label.', operations: [{ insert: { label: 'd' } }] });
    assert.ok(answer.isError, `propose was not refused: ${answer.text.slice(0, 400)}`);
    assert.match(answer.text, /^The session variable insert_id is "9000" on Chopmark's connection/);
    assert.match(answer.text, /Nothing was proposed\./);
  } finally {
    await s.db.exec("SET GLOBAL init_connect = ''");
  }
  assert.deepEqual(await rowArrays(s.db, 'app.seq'), [['1', 'a'], ['2', 'b'], ['3', 'c']]);
  // The refused preview took no number: it stopped before its INSERT.
  const proposal = await s.agent.call('propose', { table: 'app.seq', reason: 'Add a label.', operations: [{ insert: { label: 'd' } }] });
  assert.deepEqual(proposal.rows[0].key, { id: '4' }, JSON.stringify(proposal.rows[0]));
  const st = await approve(s, proposal.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.deepEqual(await rowArrays(s.db, 'app.seq'), [['1', 'a'], ['2', 'b'], ['3', 'c'], ['4', 'd']]);
});

test('M2-6 (binary log off): sync_binlog does not matter, since InnoDB\'s own log decides; a change applies with sync_binlog = 0', async () => {
  await s.db.end();
  await s.mysql.restart({ args: ['--disable-log-bin', '--sync-binlog=0'] });
  s.db = await s.mysql.root();
  try {
    assert.deepEqual(await s.db.rows('SELECT @@global.log_bin, @@global.sync_binlog'), [['0', '0']]);
    const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel note 5.', operations: [{ key: { id: '5' }, set: { label: 'cinco' } }] });
    const st = await approve(s, proposal.change_id);
    assert.equal(st.status, 'applied', st.status_reason);
    assert.deepEqual((await rowArrays(s.db, 'app.notes'))[4], ['5', 'cinco']);
  } finally {
    await s.db.end();
    await s.mysql.restart({ args: [] });
    s.db = await s.mysql.root();
  }
});
