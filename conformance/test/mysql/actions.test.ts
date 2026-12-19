// Twin of ../actions.test.ts on MySQL (engines plan 8.2 (a): "triggers per event; grants per
// action"), with MY-S-05, MY-S-06, MY-VIS-01 and MY-VIS-03 (plan 6.2 rows 7 and 8, 6.3, 6.5).
// Support is decided per action. On MySQL every trigger is a row trigger, and a trigger is
// the only user code a write can run (plan 6.2 row 8), so a table with a trigger on an
// action's event is refused for that action. Tonight every delete is refused anyway
// (plan 6.1, open decision 2). MySQL shows a table's triggers only to an account holding
// TRIGGER on it (plan 6.3), so init grants the writer TRIGGER on each chosen table, and a
// trigger whose definer is one of Chopmark's accounts refuses every action.
//
// Bugs these catch: a trigger that is not seen because the catalog read runs without the
// TRIGGER privilege (information_schema then shows nothing); a trigger refusing the wrong
// action, or not refusing; a trigger created after the review that apply does not notice,
// so it runs on the reviewed write; a preview that does not hold the table's metadata lock,
// so a trigger can be created while it runs; a writer-defined trigger let through; grants
// wider than the actions supported; --actions ignored.
//
// Assumptions: A7 to A9, A12, A16, A18, A23, A27 (ASSUMPTIONS.md); A-F3, A-F4, A-F5.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer, waitFor } from '../helpers/chopmark.ts';
import { markers, metadataLocks, rowsAsText } from './helpers/inspect.ts';
import {
  approve,
  freePort,
  PASSPHRASE,
  readConfig,
  READER,
  reportOf,
  runInit,
  serveRefuses,
  startMysqlScenario,
  unwrapped,
  WRITER,
  type MysqlScenario,
} from './helpers/scenario.ts';

const DELETES = 'Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.';

const SCHEMA = `
CREATE TABLE audit (id INT AUTO_INCREMENT PRIMARY KEY, what VARCHAR(60) NOT NULL) ENGINE=InnoDB;
CREATE TABLE stamped (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO stamped VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_insert BEFORE INSERT ON stamped FOR EACH ROW SET NEW.v = NEW.v;
CREATE TABLE kept (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO kept VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_delete AFTER DELETE ON kept FOR EACH ROW INSERT INTO audit (what) VALUES ('on_delete ran');
CREATE TABLE touched (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO touched VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_update BEFORE UPDATE ON touched FOR EACH ROW SET NEW.v = NEW.v;
CREATE TABLE logged (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO logged VALUES (1, 'a');
CREATE TRIGGER after_insert AFTER INSERT ON logged FOR EACH ROW INSERT INTO audit (what) VALUES ('after_insert ran');
CREATE TABLE narrow (id INT PRIMARY KEY, v VARCHAR(20), made DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)) ENGINE=InnoDB;
INSERT INTO narrow VALUES (1, 'a', '2026-01-01 00:00:00.000000'), (2, 'b', '2026-01-01 00:00:00.000000');
CREATE TABLE guarded (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO guarded VALUES (1, 'a');
CREATE TABLE defined (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO defined VALUES (1, 'a');
`;

const TABLES = ['app.stamped', 'app.kept', 'app.touched', 'app.logged', 'app.narrow', 'app.guarded', 'app.defined'];

let s: MysqlScenario;
let described: any;

before(async () => {
  // Through the fault proxy, so that a preview can be paused (MY-S-05).
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES, viaProxy: true });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  const found = described.tables.find((t: any) => t.table === name);
  assert.ok(found, `describe lists ${name}`);
  return found;
}

/** An account's password, from the connection string init wrote. */
function passwordOf(field: 'readerUrl' | 'writerUrl'): string {
  return decodeURIComponent(new URL(readConfig(s.dataDir)[field]).password);
}

async function auditRows(): Promise<string[]> {
  return (await s.db.rows('SELECT what FROM app.audit ORDER BY id')).map((r) => r[0]!);
}

async function startAgain(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: s.serveEnv });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

test('actions: a trigger stops only the action it fires on, in describe and at propose', async () => {
  const stamped = table('app.stamped');
  assert.deepEqual([stamped.actions.update.possible, stamped.actions.insert.possible, stamped.actions.delete.possible], [true, false, false]);
  assert.equal(stamped.actions.insert.reasons.length, 1);
  assert.match(stamped.actions.insert.reasons[0], /trigger "on_insert" runs on insert/);
  assert.deepEqual(stamped.actions.delete.reasons, [DELETES], 'tonight every delete is refused, with the sentence of plan 6.12');
  const insert = await s.agent.refusal('propose', { table: 'app.stamped', reason: 'Add.', operations: [{ insert: { id: '3', v: 'c' } }] });
  assert.match(insert, /^Rows cannot be inserted into app\.stamped: trigger "on_insert" runs on insert/);

  // A trigger on delete: updates and inserts go through; the delete is refused twice over.
  const kept = table('app.kept');
  assert.deepEqual([kept.actions.update.possible, kept.actions.insert.possible, kept.actions.delete.possible], [true, true, false]);
  assert.equal(kept.actions.delete.reasons.length, 2, JSON.stringify(kept.actions.delete.reasons));
  assert.ok(kept.actions.delete.reasons.includes(DELETES), JSON.stringify(kept.actions.delete.reasons));
  assert.equal(kept.actions.delete.reasons.filter((r: string) => /trigger "on_delete" runs on delete/.test(r)).length, 1, JSON.stringify(kept.actions.delete.reasons));
  const del = await s.agent.refusal('propose', { table: 'app.kept', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(del, /^Rows cannot be deleted from app\.kept: /);
  assert.ok(del.includes(DELETES), del);

  // A trigger on update: updates refused; inserts go through; deletes refused tonight.
  const touched = table('app.touched');
  assert.equal(touched.supported, false, 'supported says whether the table can be updated, as before');
  assert.deepEqual([touched.actions.update.possible, touched.actions.insert.possible, touched.actions.delete.possible], [false, true, false]);
  assert.match(touched.actions.update.reasons[0], /trigger "on_update" runs on update/);
  const update = await s.agent.refusal('propose', { table: 'app.touched', reason: 'Change.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
  // An update keeps release 0.2's words, as on Postgres.
  assert.match(update, /^Table app\.touched is not supported: trigger "on_update" runs on update/);
  const add = await s.agent.call('propose', { table: 'app.touched', reason: 'Add.', operations: [{ insert: { id: '3', v: 'c' } }] });
  assert.equal((await approve(s, add.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'app.touched')).map((r) => [r.id, r.v]),
    [['1', 'a'], ['2', 'b'], ['3', 'c']],
  );

  // MY-S-05: an AFTER INSERT trigger refuses inserts as a BEFORE one does; updates go through.
  const logged = table('app.logged');
  assert.deepEqual([logged.actions.update.possible, logged.actions.insert.possible, logged.actions.delete.possible], [true, false, false]);
  assert.match(logged.actions.insert.reasons[0], /trigger "after_insert" runs on insert/);
  const after = await s.agent.refusal('propose', { table: 'app.logged', reason: 'Add.', operations: [{ insert: { id: '2', v: 'x' } }] });
  assert.match(after, /^Rows cannot be inserted into app\.logged: trigger "after_insert" runs on insert/);
  assert.deepEqual(await auditRows(), [], 'no trigger ran');
});

test('MY-VIS-03: a trigger the owner made on a chosen table is visible to the writer, which holds TRIGGER on it, and not to the reader', async () => {
  const writer = await s.mysql.connect({ user: WRITER, password: passwordOf('writerUrl') });
  const reader = await s.mysql.connect({ user: READER, password: passwordOf('readerUrl') });
  try {
    const query = "SELECT EVENT_OBJECT_TABLE, TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = 'app' ORDER BY EVENT_OBJECT_TABLE, TRIGGER_NAME";
    assert.deepEqual(await writer.rows(query), [
      ['kept', 'on_delete', 'AFTER', 'DELETE'],
      ['logged', 'after_insert', 'AFTER', 'INSERT'],
      ['stamped', 'on_insert', 'BEFORE', 'INSERT'],
      ['touched', 'on_update', 'BEFORE', 'UPDATE'],
    ]);
    assert.deepEqual(await reader.rows(query), [], 'the reader, without TRIGGER, sees none of them: why the catalog is read as the writer');
  } finally {
    await writer.end();
    await reader.end();
  }
});

test('actions: init reports each table per action and grants only what each supports', async () => {
  assert.equal(reportOf(s.initOutput, 'app.stamped').status, 'update');
  assert.match(reportOf(s.initOutput, 'app.stamped').text, /^No insert: trigger "on_insert" runs on insert/);
  assert.ok(reportOf(s.initOutput, 'app.stamped').text.includes(`No delete: ${DELETES}`), reportOf(s.initOutput, 'app.stamped').text);
  assert.deepEqual(reportOf(s.initOutput, 'app.narrow'), { status: 'update, insert', text: `No delete: ${DELETES}` });
  const made = table('app.narrow').columns.find((c: any) => c.name === 'made');
  assert.match(made.insert, /^left out, the database sets the time when the change is proposed/);
  // The SQL init shows, in plan 6.5's form.
  // UPDATE is granted on the columns an update may write only (a key, an indexed or a generated
  // column is left out), so the database itself refuses a write to any other column (ruling M2-9).
  assert.ok(s.initOutput.includes("GRANT SELECT, TRIGGER, UPDATE (`v`) ON `app`.`stamped` TO 'chopmark_writer'@'localhost'"), s.initOutput);
  assert.ok(s.initOutput.includes("GRANT SELECT, TRIGGER, UPDATE (`v`), INSERT ON `app`.`kept` TO 'chopmark_writer'@'localhost'"), s.initOutput);
  assert.ok(s.initOutput.includes("GRANT SELECT, TRIGGER, UPDATE (`made`, `v`), INSERT ON `app`.`narrow` TO 'chopmark_writer'@'localhost'"), s.initOutput);
  assert.match(s.initOutput, /GRANT SELECT, TRIGGER, INSERT ON `app`\.`touched` TO 'chopmark_writer'@'localhost'/);
  const config = readConfig(s.dataDir);
  const recorded = Object.fromEntries(config.tables.map((t: any) => [t.name, t.actions]));
  assert.deepEqual(recorded, {
    stamped: ['update'],
    kept: ['update', 'insert'],
    touched: ['insert'],
    logged: ['update'],
    narrow: ['update', 'insert'],
    guarded: ['update', 'insert'],
    defined: ['update', 'insert'],
  });
  assert.ok(config.tables.every((t: any) => t.schema === 'app' && Array.isArray(t.sequences) && t.sequences.length === 0), JSON.stringify(config.tables));
  // What the server says the writer holds on the application's tables: exactly that, and TRIGGER on each.
  const grants = (await s.db.rows("SHOW GRANTS FOR 'chopmark_writer'@'localhost'")).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.'));
  assert.deepEqual(grants.sort(), [
    'GRANT SELECT, INSERT, TRIGGER ON `app`.`touched` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, INSERT, UPDATE (`made`, `v`), TRIGGER ON `app`.`narrow` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`defined` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`guarded` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`kept` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, UPDATE (`v`), TRIGGER ON `app`.`logged` TO `chopmark_writer`@`localhost`',
    'GRANT SELECT, UPDATE (`v`), TRIGGER ON `app`.`stamped` TO `chopmark_writer`@`localhost`',
  ]);
});

test('actions: a trigger on insert added after an insert\'s review makes it stale, and the trigger never runs', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.narrow', reason: 'Add.', operations: [{ insert: { id: '30', v: 'x' } }] });
  await s.db.exec("CREATE TRIGGER app.late_insert BEFORE INSERT ON app.narrow FOR EACH ROW INSERT INTO app.audit (what) VALUES ('late_insert ran')");
  try {
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /^The table changed since the review: .*trigger/);
    assert.deepEqual(await auditRows(), [], 'the trigger ran');
    assert.ok(!(await rowsAsText(s.db, 'app.narrow')).some((r) => r.id === '30'));
    assert.deepEqual(await markers(s.db, proposal.change_id), []);
  } finally {
    await s.db.exec('DROP TRIGGER app.late_insert');
  }
});

test('MY-S-05: a trigger on update created after an update\'s review: apply ends stale, and the trigger never ran (its audit table stays empty)', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.narrow', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
  await s.db.exec("CREATE TRIGGER app.late_update BEFORE UPDATE ON app.narrow FOR EACH ROW INSERT INTO app.audit (what) VALUES ('late_update ran')");
  try {
    const status = await approve(s, proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /^The table changed since the review: .*trigger/);
    assert.deepEqual(await auditRows(), []);
    assert.equal((await rowsAsText(s.db, 'app.narrow'))[0]!.v, 'a');
    assert.deepEqual(await markers(s.db, proposal.change_id), []);
  } finally {
    await s.db.exec('DROP TRIGGER app.late_update');
  }
});

test('MY-S-05: a CREATE TRIGGER issued while a preview holds the table waits for the preview\'s metadata lock; it cannot slip in, and no trigger runs', async () => {
  const fired = s.proxy!.arm(/\bWHERE\s+FALSE\b/i, 'pause-next');
  const proposing = s.agent.raw('propose', { table: 'app.guarded', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  await fired;
  const ddl = await s.mysql.root();
  try {
    await ddl.exec('SET SESSION lock_wait_timeout = 2');
    const started = Date.now();
    const creating = ddl
      .exec("CREATE TRIGGER app.guarded_bu BEFORE UPDATE ON app.guarded FOR EACH ROW INSERT INTO app.audit (what) VALUES ('guarded_bu ran')")
      .then(
        () => 'created',
        (error: { errno?: number }) => error.errno,
      );
    await waitFor('the CREATE TRIGGER to wait', async () => (await metadataLocks(s.db, 'app.guarded')).some((l) => l.user === 'root' && l.status === 'PENDING'), 5000, 50);
    const locks = await metadataLocks(s.db, 'app.guarded');
    assert.ok(
      // An update's touch takes the write metadata lock (design 28, dispute D6): with only the
      // read lock, the waiting DDL and the preview's own write would deadlock.
      locks.some((l) => l.user === WRITER && l.type === 'SHARED_WRITE' && l.status === 'GRANTED' && l.duration === 'TRANSACTION'),
      `the preview holds the table for its whole transaction: ${JSON.stringify(locks)}`,
    );
    assert.equal(await creating, 1205, 'the CREATE TRIGGER gave up waiting for the preview');
    assert.ok(Date.now() - started >= 1900, 'it waited its lock_wait_timeout');
    s.proxy!.release('forward');
    const answer = await proposing;
    assert.equal(answer.isError, false, answer.text);
    const proposal = JSON.parse(answer.text);
    assert.equal(proposal.status, 'pending');
    assert.equal(await s.db.value("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = 'app' AND EVENT_OBJECT_TABLE = 'guarded'"), '0');
    assert.equal((await approve(s, proposal.change_id)).status, 'applied');
    assert.deepEqual(await rowsAsText(s.db, 'app.guarded'), [{ id: '1', v: 'b' }]);
    assert.deepEqual(await auditRows(), []);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await ddl.end();
  }
});

test('MY-S-06: a trigger whose DEFINER is Chopmark\'s writer refuses every action on its table, naming the definer', async () => {
  await s.db.exec("CREATE DEFINER = 'chopmark_writer'@'localhost' TRIGGER app.defined_bi BEFORE INSERT ON app.defined FOR EACH ROW SET NEW.v = NEW.v");
  try {
    const defined = (await s.agent.call('describe', {})).tables.find((t: any) => t.table === 'app.defined');
    assert.deepEqual([defined.actions.update.possible, defined.actions.insert.possible, defined.actions.delete.possible], [false, false, false]);
    for (const action of ['update', 'insert'] as const) {
      const naming = defined.actions[action].reasons.filter((r: string) => /chopmark_writer@localhost/.test(r) && /definer/i.test(r));
      assert.equal(naming.length, 1, `${action}: ${JSON.stringify(defined.actions[action].reasons)}`);
    }
    const update = await s.agent.refusal('propose', { table: 'app.defined', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
    assert.match(update, /chopmark_writer@localhost/);
    assert.match(update, /definer/i);
    const insert = await s.agent.refusal('propose', { table: 'app.defined', reason: 'Add.', operations: [{ insert: { id: '2', v: 'b' } }] });
    assert.match(insert, /chopmark_writer@localhost/);
    assert.deepEqual(await rowsAsText(s.db, 'app.defined'), [{ id: '1', v: 'a' }]);
  } finally {
    await s.db.exec('DROP TRIGGER app.defined_bi');
  }
});

test('actions: a grant Chopmark did not make for an action is refused by the privilege check', async () => {
  await s.db.exec("GRANT INSERT ON app.stamped TO 'chopmark_writer'@'localhost'");
  try {
    const said = await s.agent.refusal('propose', { table: 'app.narrow', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] });
    assert.match(said, /chopmark_writer/);
    assert.match(said, /INSERT/);
    assert.match(said, /app\.stamped/);
    assert.ok(said.includes('REVOKE INSERT ON `app`.`stamped` FROM `chopmark_writer`@`localhost`;'), said);
    assert.equal((await rowsAsText(s.db, 'app.narrow'))[1]!.v, 'b');
  } finally {
    await s.db.exec("REVOKE INSERT ON app.stamped FROM 'chopmark_writer'@'localhost'");
  }
});

test('MY-VIS-01: with TRIGGER revoked from the writer on a chosen table, serve refuses to start, naming the missing grant and why it is needed', async () => {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  await s.db.exec("REVOKE TRIGGER ON app.narrow FROM 'chopmark_writer'@'localhost'");
  try {
    const result = await serveRefuses(s.projectDir, s.dataDir, s.port);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    // The grant, the table, and why (step 3 of the review: "/see/" and "/triggers/" matched any sentence).
    assert.match(said, /TRIGGER, so that it sees the table's triggers \(MySQL shows an account a table's triggers only when it holds TRIGGER on it\)/);
    assert.match(said, /app\.narrow/);
    assert.doesNotMatch(result.stdout, /Review page:/);
  } finally {
    await s.db.exec("GRANT TRIGGER ON app.narrow TO 'chopmark_writer'@'localhost'");
    await startAgain();
  }
});

test('actions: --actions narrows what init grants, and an action it left out is refused with the way to grant it', async () => {
  const dir = join(s.projectDir, 'narrowed');
  const port = await freePort();
  const init = await runInit(s.projectDir, { dir, tables: ['app.narrow'], port, url: s.appUrl, args: ['--role-prefix', 'narrowed', '--actions', 'update'], clientConfig: null });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.deepEqual(reportOf(init.stdout, 'app.narrow'), { status: 'update', text: `No delete: ${DELETES} Left out by --actions: insert` });
  assert.ok(init.stdout.includes("GRANT SELECT, TRIGGER, UPDATE (`made`, `v`) ON `app`.`narrow` TO 'narrowed_writer'@'localhost'"), init.stdout);
  const grants = (await s.db.rows("SHOW GRANTS FOR 'narrowed_writer'@'localhost'")).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.'));
  assert.deepEqual(grants, ['GRANT SELECT, UPDATE (`made`, `v`), TRIGGER ON `app`.`narrow` TO `narrowed_writer`@`localhost`']);
  const token = /\n {2}Header\n {4}Authorization: Bearer ([A-Za-z0-9_-]{43})\n/.exec(init.stdout)![1]!;
  const server = await startServer({ cwd: s.projectDir, dir, port });
  const agent = await connectAgent(server.base, token);
  try {
    const narrow = (await agent.call('describe', {})).tables[0];
    assert.equal(narrow.table, 'app.narrow');
    assert.equal(narrow.actions.insert.possible, false);
    // No insert notes when the agent cannot insert (design section 23.15, R7).
    assert.ok(narrow.columns.length === 3 && narrow.columns.every((c: any) => !('insert' in c)), JSON.stringify(narrow.columns));
    assert.match(narrow.actions.insert.reasons[0], /^init did not grant Chopmark's writer role INSERT on app\.narrow \(the table did not support it when init ran, or --actions left it out\), so it may not insert into app\.narrow\. To grant it, run chopmark init --replace/);
    const said = await agent.refusal('propose', { table: 'app.narrow', reason: 'Add.', operations: [{ insert: { id: '9', v: 'x' } }] });
    assert.match(said, /^init did not grant Chopmark's writer role INSERT on app\.narrow/);
    assert.match(server.output(), /\nTables for the agent\n {2}app\.narrow {3}update\n +No insert: init did not grant/);
  } finally {
    await agent.close();
    await server.stop();
  }
});
