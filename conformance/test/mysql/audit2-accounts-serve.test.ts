// Audit M4 (the re-audit), the accounts, after init: M4-5, M4-7, M4-15 and note M2-9.
//
// The rule (coordinator's ruling): serve, as the writer and as the reader, checks at start and
// before each apply what those accounts can see about themselves (who MySQL says they are,
// their own grants, that no role or proxy is in use, which databases, tables and routines they
// can see) and refuses on any surprise; before an apply this runs before START TRANSACTION.
// What the accounts cannot see (a second password, a same-name account's login) is a limit,
// stated in init's closing text and in NOTES, never claimed as detected.
//
// M2-9: the writer holds UPDATE only on the columns an update may write (no column of an
// index, no generated column), so "apply never writes an indexed column" is the database's
// rule too. A column added later is not granted; an index added later on a granted column is
// refused, with the REVOKE.
//
// Bugs these catch: grants of a same-name or anonymous account reaching the agent unseen; a
// proxy mapping called something else; a table-wide UPDATE; a check of the columns run after
// the apply's transaction began.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generalLogOf, markers, rowArrays } from './helpers/inspect.ts';
import { type TextConnection } from './helpers/mysql-server.ts';
import { approve, readConfig, restartServe, serveRefuses, startMysqlScenario, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL UNIQUE, k INT, note VARCHAR(40), stamp DATETIME(6) NULL ON UPDATE CURRENT_TIMESTAMP(6), g INT AS (id * 2) VIRTUAL, KEY (k)) ENGINE=InnoDB;
INSERT INTO t (id, code, k, note) VALUES (1, 'a', 1, 'one'), (2, 'b', 2, 'two'), (3, 'c', 3, 'three'), (4, 'd', 4, 'four'), (5, 'e', 5, 'five');
CREATE TABLE secret (id INT PRIMARY KEY, card VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO secret VALUES (1, 'not-given-to-chopmark');
`;

const T_LINE = 'GRANT SELECT, INSERT, UPDATE (`note`, `stamp`), TRIGGER ON `app`.`t` TO `chopmark_writer`@`localhost`';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'] });
});

after(async () => {
  await s?.stop();
});

async function writer(): Promise<TextConnection> {
  const u = new URL(readConfig(s.dataDir).writerUrl);
  return s.mysql.connect({ user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) });
}

async function propose(id: string, note: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'app.t', reason: 'Change a note.', operations: [{ key: { id }, set: { note } }] })).change_id;
}

/** Approves, and returns the status and whether the writer began a transaction meanwhile. */
async function approveWatching(changeId: string): Promise<{ status: any; began: boolean }> {
  const from = (await generalLogOf(s.db, WRITER)).length;
  const status = await approve(s, changeId);
  const sent = (await generalLogOf(s.db, WRITER)).slice(from).filter((e) => e.command === 'Query').map((e) => e.argument);
  return { status, began: sent.some((q) => /^START TRANSACTION/i.test(q)) };
}

async function startRefused(): Promise<string> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const refused = await serveRefuses(s.projectDir, s.dataDir, s.port);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.doesNotMatch(refused.stdout, /Review page:/);
  return unwrapped(refused.stderr);
}

test('M2-9: init grants the writer UPDATE only on the columns an update may write; the server itself refuses the writer an indexed or generated column', async () => {
  assert.ok(s.initOutput.includes("GRANT SELECT, TRIGGER, UPDATE (`note`, `stamp`), INSERT ON `app`.`t` TO 'chopmark_writer'@'localhost'"), s.initOutput);
  const grants = (await s.db.rows("SHOW GRANTS FOR 'chopmark_writer'@'localhost'")).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.'));
  assert.deepEqual(grants, [T_LINE]);
  const w = await writer();
  try {
    await w.exec('START TRANSACTION');
    const refused: [string, string][] = [['id = 9', 'id'], ["code = 'zz'", 'code'], ['k = 9', 'k'], ['g = 9', 'g']];
    assert.equal(refused.length, 4);
    for (const [set, column] of refused) {
      // The server's privilege check, error 1143, for every one (3105, the generated-column
      // error, would mean the grant let the write through to the column's own rule).
      await assert.rejects(w.raw.query(`UPDATE app.t SET ${set} WHERE id = 1`), (e: { errno?: number; message?: string }) => {
        assert.equal(e.errno, 1143, `${set}: ${e.message}`);
        assert.equal(e.message, `UPDATE command denied to user 'chopmark_writer'@'localhost' for column '${column}' in table 't'`);
        return true;
      });
    }
    assert.equal((await w.exec("UPDATE app.t SET note = 'direct' WHERE id = 1")).affectedRows, 1);
    await w.exec('ROLLBACK');
  } finally {
    await w.end();
  }
  assert.deepEqual((await rowArrays(s.db, 'app.t'))[0]!.slice(0, 4), ['1', 'a', '1', 'one']);
  // A change of note still applies, and the self-updating column is written as previewed.
  const id = await propose('1', 'uno');
  const { status } = await approveWatching(id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowArrays(s.db, 'app.t'))[0]![3], 'uno');
});

test('M2-9: a table-wide UPDATE granted later is refused at propose and at serve start, with the statements that put the column grant back', async () => {
  await s.db.exec(`GRANT UPDATE ON app.t TO '${WRITER}'@'localhost'`);
  const fix = 'REVOKE UPDATE ON `app`.`t` FROM `chopmark_writer`@`localhost`; GRANT UPDATE (`note`, `stamp`) ON `app`.`t` TO `chopmark_writer`@`localhost`;';
  try {
    const said = await s.agent.refusal('propose', { table: 'app.t', reason: 'Change a note.', operations: [{ key: { id: '2' }, set: { note: 'x' } }] });
    assert.ok(said.includes(fix), said);
    assert.ok((await startRefused()).includes(fix));
  } finally {
    for (const statement of fix.split('; ')) await s.db.exec(statement.replace(/;$/, ''));
    await restartServe(s);
  }
  assert.deepEqual((await s.db.rows("SHOW GRANTS FOR 'chopmark_writer'@'localhost'")).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.')), [T_LINE]);
});

test('M2-9: an index added later on a granted column refuses serve start, with the REVOKE (a change reviewed before it is stale); a column added later is simply not granted', async () => {
  const waiting = await propose('2', 'dos');
  await s.db.exec('ALTER TABLE app.t ADD INDEX note_ix (note)');
  const revoke = 'REVOKE UPDATE (`note`) ON `app`.`t` FROM `chopmark_writer`@`localhost`;';
  try {
    const { status } = await approveWatching(waiting);
    assert.equal(status.status, 'stale', status.status_reason);
    const said = await startRefused();
    assert.match(said, /may update column note of app\.t, which is part of an index now/);
    assert.ok(said.includes(revoke), said);
  } finally {
    await s.db.exec('ALTER TABLE app.t DROP INDEX note_ix');
    await restartServe(s);
  }
  assert.equal((await rowArrays(s.db, 'app.t'))[1]![3], 'two');
  // A plain column added later: serve starts, and the writer may not update it.
  await s.db.exec('ALTER TABLE app.t ADD COLUMN extra VARCHAR(20)');
  try {
    await restartServe(s);
    const said = await s.agent.refusal('propose', { table: 'app.t', reason: 'Set extra.', operations: [{ key: { id: '3' }, set: { extra: 'x' } }] });
    assert.match(said, /UPDATE command denied to user 'chopmark_writer'@'localhost' for column 'extra'/);
    // A self-updating column added later is not granted either: an apply that would write it is refused before its transaction.
    await s.db.exec('ALTER TABLE app.t ADD COLUMN touched DATETIME(6) NULL ON UPDATE CURRENT_TIMESTAMP(6)');
    const later = await propose('3', 'tres');
    const { status, began } = await approveWatching(later);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.match(status.status_reason, /may not update column "touched" of app\.t/);
    assert.match(status.status_reason, /chopmark init --replace/);
    assert.equal(began, false);
    assert.deepEqual(await markers(s.db, later), []);
  } finally {
    await s.db.exec('ALTER TABLE app.t DROP COLUMN extra, DROP COLUMN touched');
    await restartServe(s);
  }
  assert.equal((await rowArrays(s.db, 'app.t'))[2]![3], 'three');
});

test('M4-5: grants of an account with the reader\'s or the writer\'s user name at another host, made after init, are seen: serve start refuses, and an apply is refused before its transaction', async () => {
  await s.db.exec("CREATE USER 'chopmark_reader'@'%' ACCOUNT LOCK; GRANT SELECT ON app.secret TO 'chopmark_reader'@'%'");
  try {
    const said = await startRefused();
    assert.match(said, /chopmark_reader/);
    assert.match(said, /can see app\.secret, which init did not give it/);
  } finally {
    await s.db.exec("DROP USER 'chopmark_reader'@'%'");
    await restartServe(s);
  }
  const waiting = await propose('4', 'cuatro');
  await s.db.exec("CREATE USER 'chopmark_writer'@'%' ACCOUNT LOCK; GRANT SELECT ON app.secret TO 'chopmark_writer'@'%'");
  try {
    const { status, began } = await approveWatching(waiting);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.match(status.status_reason, /can see app\.secret, which init did not give it/);
    assert.equal(began, false);
    assert.deepEqual(await markers(s.db, waiting), []);
    assert.equal((await rowArrays(s.db, 'app.t'))[3]![3], 'four');
  } finally {
    await s.db.exec("DROP USER 'chopmark_writer'@'%'");
  }
  // An anonymous database grant reaches every account: seen the same way.
  await s.db.exec("CREATE DATABASE anon; CREATE TABLE anon.a (id INT PRIMARY KEY); CREATE USER ''@'%' ACCOUNT LOCK; GRANT SELECT ON anon.* TO ''@'%'");
  try {
    assert.match(await startRefused(), /can see anon\.a, which init did not give it/);
  } finally {
    await s.db.exec("DROP USER ''@'%'; DROP DATABASE anon");
    await restartServe(s);
  }
});

test('M4-15: when MySQL maps the writer\'s login to another account through a proxy, serve says so', async () => {
  await s.db.exec("CREATE USER 'stand_in'@'localhost' IDENTIFIED BY 'stand-in-password'; SET GLOBAL check_proxy_users = ON; SET GLOBAL caching_sha2_password_proxy_users = ON; GRANT PROXY ON 'stand_in'@'localhost' TO 'chopmark_writer'@'localhost'");
  try {
    const said = await startRefused();
    assert.match(said, /CURRENT_USER\(\) is "stand_in@localhost"/);
    assert.match(said, /through a proxy/);
  } finally {
    await s.db.exec("REVOKE PROXY ON 'stand_in'@'localhost' FROM 'chopmark_writer'@'localhost'; DROP USER 'stand_in'@'localhost'; SET GLOBAL check_proxy_users = OFF; SET GLOBAL caching_sha2_password_proxy_users = OFF");
    await restartServe(s);
  }
});

test('M4-7: init\'s closing text states what serve checks and what it cannot see, and claims no more', async () => {
  const said = unwrapped(s.initOutput);
  assert.match(said, /serve checks both accounts when it starts and before each change it applies, from what each account can see of itself/);
  assert.match(said, /It cannot see an account's passwords, or other accounts/);
  assert.match(said, /a second password/);
  assert.match(said, /another account with the same user name/);
  assert.doesNotMatch(said, /second password[^.]*(is|are) (seen|detected|refused)/);
});
