// Twin of ../foreign-key-reach.test.ts on MySQL (engines plan 8.2 (a): "keys declared on the
// chosen table to a table not given"), with MY-S-07, MY-S-08 and MY-VIS-02.
//
// Plan 6.2 rows 9 and 10, and 6.3: a foreign key's check tells the agent about rows of the
// table at its other end, so a column of a key to a table the agent was not given cannot be
// changed, and must be null in an inserted row. On MySQL a key declared on a table Chopmark's
// accounts hold no privilege on is expected to be invisible to them (6.3); MY-VIS-02 decides
// that on the live server, as Chopmark's own writer account, and asserts the build's behaviour
// for whichever way it goes. Tonight every column in any index is locked anyway (6.1, open
// decision 2): a key can only point at indexed columns, and InnoDB indexes every key column.
//
// Bugs these catch: a refusal whose text differs with the guessed value (the agent learns
// whether a row exists in a table it cannot read); MySQL's own foreign key error reaching the
// agent; a build that trusts information_schema to show every key pointing at a table, when
// MySQL hides the ones declared on tables Chopmark cannot read; a key added after the review
// going unseen at apply; an insert whose key has no parent that is only refused at COMMIT.
//
// Assumptions: A2, A9, A12, A18, A19, A28, A-D12 (the insert note and refusal for a key to a
// table not given, as on Postgres).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generalLogOf, historyMark, rowsAsText, statementsSince } from './helpers/inspect.ts';
import { withoutR13 } from './helpers/no-witness.ts';
import { approve, changeFiles, readConfig, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const DELETES = 'Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.';

const SCHEMA = `
CREATE TABLE secrets (code VARCHAR(20) PRIMARY KEY, note VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO secrets VALUES ('known', 'hidden'), ('a', 'hidden too');
CREATE TABLE orders (id INT PRIMARY KEY, secret_code VARCHAR(20), v VARCHAR(20),
  CONSTRAINT orders_secret_fk FOREIGN KEY (secret_code) REFERENCES secrets (code)) ENGINE=InnoDB;
INSERT INTO orders VALUES (1, 'known', 'a'), (2, 'known', 'a');
CREATE TABLE accounts (id INT PRIMARY KEY, handle VARCHAR(20) UNIQUE, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO accounts VALUES (1, 'h1', 'a');
CREATE TABLE audit (id INT PRIMARY KEY, account_handle VARCHAR(20),
  CONSTRAINT audit_handle_fk FOREIGN KEY (account_handle) REFERENCES accounts (handle)) ENGINE=InnoDB;
INSERT INTO audit VALUES (1, 'h1');
CREATE TABLE parents (id INT PRIMARY KEY, code VARCHAR(20) NOT NULL UNIQUE, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO parents VALUES (1, 'p1', 'a'), (2, 'p2', 'b');
CREATE TABLE kids (id INT PRIMARY KEY, parent_id INT, parent_code VARCHAR(20), v VARCHAR(20),
  CONSTRAINT kids_parent_fk FOREIGN KEY (parent_id) REFERENCES parents (id),
  CONSTRAINT kids_code_fk FOREIGN KEY (parent_code) REFERENCES parents (code) ON UPDATE CASCADE) ENGINE=InnoDB;
INSERT INTO kids VALUES (1, 1, 'p1', 'a');
CREATE TABLE tree (id INT PRIMARY KEY, up INT, v VARCHAR(20),
  CONSTRAINT tree_up_fk FOREIGN KEY (up) REFERENCES tree (id)) ENGINE=InnoDB;
INSERT INTO tree VALUES (1, NULL, 'root'), (2, 1, 'leaf');
`;

let s: MysqlScenario;
let described: any;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.orders', 'app.accounts', 'app.parents', 'app.kids', 'app.tree'] });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  const found = described.tables.find((t: { table: string }) => t.table === name);
  assert.ok(found, `describe has no ${name}`);
  return found;
}

function column(name: string, col: string): any {
  const found = table(name).columns.find((c: { name: string }) => c.name === col);
  assert.ok(found, `describe has no column ${col} of ${name}`);
  return found;
}

async function applied(name: string, key: string, set: Record<string, string | null>): Promise<void> {
  const proposal = await s.agent.call('propose', { table: name, reason: 'A change to a key.', operations: [{ key: { id: key }, set }] });
  const status = await approve(s, proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
}

test('foreign key reach: a column of a key that points to a table the agent was not given cannot be asked for, whatever value is guessed', async () => {
  const answers: string[] = [];
  for (const guess of ['known', 'guess']) {
    const said = await s.agent.refusal('propose', { table: 'app.orders', reason: 'Probe a hidden table.', operations: [{ key: { id: '1' }, set: { secret_code: guess } }] });
    assert.match(said, /^Operation 1: column "secret_code" cannot be changed: /);
    assert.doesNotMatch(said, /foreign key constraint fails|Cannot add or update|\b1452\b/);
    answers.push(said);
  }
  // A guess that names a row of app.secrets and one that does not get the same answer.
  assert.equal(answers.length, 2);
  assert.equal(answers[0], answers[1]);
  assert.equal(column('app.orders', 'secret_code').changeable, false);
  // The table's other columns can still be changed.
  assert.equal(column('app.orders', 'v').changeable, true);
  await applied('app.orders', '1', { v: 'known' });
  assert.deepEqual(await rowsAsText(s.db, 'app.orders'), [
    { id: '1', secret_code: 'known', v: 'known' },
    { id: '2', secret_code: 'known', v: 'a' },
  ]);
});

test('MY-S-08: an insert into the chosen table may not give a value to a key that points to a table not given (the same answer whatever the guess); NULL works; no foreign key error reaches the agent', async () => {
  assert.match(column('app.orders', 'secret_code').insert, /^must be null in an inserted row/);
  const answers: string[] = [];
  for (const guess of ['known', 'guess']) {
    const said = await s.agent.refusal('propose', { table: 'app.orders', reason: 'Probe a hidden table.', operations: [{ insert: { id: '10', secret_code: guess, v: 'x' } }] });
    assert.match(said, /^Operation 1: column "secret_code" must be null in an inserted row: it is part of the foreign key "orders_secret_fk", which points to app\.secrets, a table the agent was not given/);
    assert.doesNotMatch(said, /foreign key constraint fails|Cannot add or update|\b1452\b/);
    answers.push(said);
  }
  assert.equal(answers[0], answers[1]);
  assert.deepEqual((await rowsAsText(s.db, 'app.orders')).map((r) => r.id), ['1', '2'], 'nothing was inserted');
  const ok = await s.agent.call('propose', { table: 'app.orders', reason: 'A row with no secret code.', operations: [{ insert: { id: '10', secret_code: null, v: 'x' } }] });
  assert.equal((await approve(s, ok.change_id)).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'app.orders'))[2], { id: '10', secret_code: null, v: 'x' });
});

test('MY-VIS-02: the decider: a foreign key declared on a table Chopmark was not given, pointing at a chosen one, as Chopmark\'s writer sees it; the build\'s rules match what MySQL shows', async (t) => {
  // The key exists (root sees it), and the server's default restricts keys to unique keys.
  assert.deepEqual(
    await s.db.rows("SELECT CONSTRAINT_NAME, TABLE_NAME, REFERENCED_TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'app' AND REFERENCED_TABLE_NAME = 'accounts'"),
    [['audit_handle_fk', 'audit', 'accounts']],
  );
  assert.deepEqual(await s.db.rows('SELECT @@global.restrict_fk_on_non_standard_key'), [['1']]);
  const url = new URL(readConfig(s.dataDir).writerUrl);
  const writer = await s.mysql.connect({ user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
  let visible: boolean;
  try {
    assert.deepEqual(await writer.rows('SELECT CURRENT_USER()'), [[`${WRITER}@localhost`]]);
    const rc = await writer.rows("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'app' AND REFERENCED_TABLE_NAME = 'accounts'");
    const kcu = await writer.rows("SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = 'app' AND REFERENCED_TABLE_NAME = 'accounts'");
    // The two views agree with each other, whichever way it goes.
    assert.deepEqual(rc, kcu);
    visible = rc.length > 0;
    // The wider view (plan 6.3, decision 3; open decision 2 (b)) needs PROCESS, which the writer does not hold.
    await assert.rejects(writer.raw.query('SELECT * FROM information_schema.INNODB_FOREIGN'), (error: { errno?: number }) => error.errno === 1227);
  } finally {
    await writer.end();
  }
  t.diagnostic(`MY-VIS-02 on MySQL ${await s.db.value('SELECT VERSION()')}: the key app.audit -> app.accounts is ${visible ? 'VISIBLE' : 'INVISIBLE'} to ${WRITER}`);
  const said = await s.agent.refusal('propose', { table: 'app.accounts', reason: 'Probe who references it.', operations: [{ key: { id: '1' }, set: { handle: 'h2' } }] });
  const accounts = table('app.accounts');
  if (!visible) {
    // Plan 6.3, decision 3: Chopmark cannot know of the key, so every indexed column is locked and deletes wait.
    assert.match(said, /^Operation 1: column "handle" cannot be changed: .*part of an index/);
    assert.deepEqual([column('app.accounts', 'handle').changeable, column('app.accounts', 'handle').note], [false, 'not changeable: part of an index']);
    assert.deepEqual([accounts.actions.delete.possible, accounts.actions.delete.reasons], [false, [DELETES]]);
    // Nothing Chopmark says names the table it was not given.
    assert.doesNotMatch(said, /audit/);
    assert.doesNotMatch(JSON.stringify(described), /audit/);
    // Init's output names the table in no form (app.audit, `audit`, or the bare word), outside R13's
    // fixed sentences, one of which says "any audit or proxy log" in every init on MySQL.
    assert.doesNotMatch(withoutR13(s.initOutput), /audit/);
  } else {
    // Postgres's rules (rows 9 and 10) apply: the key is named, and the column is locked by it.
    assert.match(said, /^Operation 1: column "handle" cannot be changed: it is part of the foreign key "audit_handle_fk", which points at it from app\.audit, a table the agent was not given/);
    assert.equal(column('app.accounts', 'handle').changeable, false);
    assert.match(JSON.stringify(column('app.accounts', 'handle')), /audit_handle_fk/);
    assert.equal(accounts.actions.delete.possible, false);
    assert.match(accounts.actions.delete.reasons.join('\n'), /audit_handle_fk/);
  }
  assert.deepEqual((await rowsAsText(s.db, 'app.accounts'))[0], { id: '1', handle: 'h1', v: 'a' });
});

test('foreign key reach (MySQL, tonight): the columns of keys between chosen tables, and of a key onto the same table, are locked as part of an index', async () => {
  for (const [name, col] of [['app.kids', 'parent_id'], ['app.parents', 'id'], ['app.tree', 'up']] as const) {
    assert.deepEqual([column(name, col).changeable, column(name, col).note], [false, 'not changeable: part of an index'], `${name}.${col}`);
  }
  const said = await s.agent.refusal('propose', { table: 'app.kids', reason: 'Move a kid.', operations: [{ key: { id: '1' }, set: { parent_id: '2' } }] });
  assert.match(said, /^Operation 1: column "parent_id" cannot be changed: .*part of an index/);
  assert.equal((await rowsAsText(s.db, 'app.kids'))[0]!.parent_id, '1');
});

test(
  'foreign key reach: a key to a chosen table, or to the same table, changes nothing',
  { skip: 'waits for open decision 2 (engines plan 10.1): updates of indexed columns on MySQL' },
  async () => {
    assert.equal(column('app.kids', 'parent_id').changeable, true);
    assert.equal(column('app.parents', 'id').changeable, true);
    assert.equal(column('app.tree', 'up').changeable, true);
    await applied('app.kids', '1', { parent_id: '2' });
    await applied('app.tree', '2', { up: null });
  },
);

test('foreign key reach: a key to a table the agent was not given, added after the review, stops the apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.orders', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'known' } }] });
  // The row MY-S-08 inserted holds v = 'x', which is no code of app.secrets: the owner makes it
  // fit before adding the key (dispute D4), on another row than the change's.
  await s.db.exec("UPDATE app.orders SET v = 'a' WHERE id = 10");
  await s.db.exec('ALTER TABLE app.orders ADD CONSTRAINT orders_v_fk FOREIGN KEY (v) REFERENCES app.secrets (code)');
  try {
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale', JSON.stringify(status));
    assert.equal((await rowsAsText(s.db, 'app.orders'))[1]!.v, 'a');
  } finally {
    await s.db.exec('ALTER TABLE app.orders DROP FOREIGN KEY orders_v_fk, DROP INDEX orders_v_fk');
  }
});

test('MY-S-07: a column another chosen table\'s key references with ON UPDATE CASCADE cannot be changed (the cascade would write rows the review does not show)', async () => {
  const said = await s.agent.refusal('propose', { table: 'app.parents', reason: 'Rename a parent code.', operations: [{ key: { id: '1' }, set: { code: 'p9' } }] });
  assert.match(said, /^Operation 1: column "code" cannot be changed: /);
  assert.equal(column('app.parents', 'code').changeable, false);
  assert.deepEqual(await rowsAsText(s.db, 'app.parents'), [
    { id: '1', code: 'p1', v: 'a' },
    { id: '2', code: 'p2', v: 'b' },
  ]);
  assert.deepEqual((await rowsAsText(s.db, 'app.kids'))[0], { id: '1', parent_id: '1', parent_code: 'p1', v: 'a' });
});

test(
  'MY-S-07 (after open decision 2): the refusal names the cascading key',
  { skip: 'waits for open decision 2 (engines plan 10.1): updates of indexed columns on MySQL' },
  async () => {
    const said = await s.agent.refusal('propose', { table: 'app.parents', reason: 'Rename a parent code.', operations: [{ key: { id: '1' }, set: { code: 'p9' } }] });
    assert.match(said, /^Operation 1: column "code" cannot be changed: it is referenced by app\.kids \(constraint "kids_code_fk"\) with ON UPDATE CASCADE/);
    assert.equal(column('app.parents', 'code').note, 'not changeable: referenced by app.kids (constraint "kids_code_fk") with ON UPDATE CASCADE; changing it would write to that table');
  },
);

test('MY-S-07: an insert whose key has no parent row fails at its own INSERT in the preview, not at a COMMIT (InnoDB defers no key check); nothing is pending', async () => {
  const pending = changeFiles(s.dataDir).length;
  const mark = await historyMark(s.db);
  const logBefore = (await generalLogOf(s.db, WRITER)).length;
  const said = await s.agent.refusal('propose', { table: 'app.kids', reason: 'A kid with no parent.', operations: [{ insert: { id: '2', parent_id: '99', parent_code: null, v: 'orphan' } }] });
  assert.match(said, /^The database refused the change in the preview: Cannot add or update a child row: a foreign key constraint fails \(`app`\.`kids`, CONSTRAINT `kids_parent_fk`/);
  assert.equal(changeFiles(s.dataDir).length, pending, 'a refused proposal makes no change');
  // What reached the server: the INSERT failed with 1452 by itself, and its connection never sent COMMIT.
  const statements = await statementsSince(s.db, mark, [s.db]);
  const failed = statements.filter((st) => /^\s*INSERT\s+INTO\s+`?app`?\.`?kids`?/i.test(st.sql ?? ''));
  assert.equal(failed.length, 1, JSON.stringify(statements));
  assert.equal(failed[0]!.errno, '1452');
  const sameConnection = statements.filter((st) => st.thread === failed[0]!.thread).map((st) => (st.sql ?? '').trim().toUpperCase());
  assert.ok(!sameConnection.includes('COMMIT'), sameConnection.join(' | '));
  const writerLog = (await generalLogOf(s.db, WRITER)).slice(logBefore);
  assert.ok(writerLog.some((e) => e.command === 'Query' && /^\s*INSERT\s+INTO\s+`?app`?\.`?kids`?/i.test(e.argument)), 'the writer sent the INSERT');
  assert.ok(!writerLog.some((e) => e.command === 'Query' && e.argument.trim().toUpperCase() === 'COMMIT'), 'the preview never commits');
  assert.deepEqual((await rowsAsText(s.db, 'app.kids')).map((r) => r.id), ['1']);
});
