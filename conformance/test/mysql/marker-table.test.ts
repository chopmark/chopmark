// Twin of ../marker-table.test.ts on MySQL (engines plan 8.2 (a): "chopmark.applied made
// MyISAM, given a trigger, a column, another primary key, dropped"; plan 6.5 and 6.9).
// Whether a change was applied is read from chopmark.applied, so it and chopmark.installation
// must be exactly as init made them: InnoDB (a rollback does not undo a MyISAM write; a crash
// empties a MEMORY table), the columns, character sets, keys and CHECK of plan 6.5, and no
// triggers. init (init --replace included, which must not take an existing table as it is),
// every serve start, and apply each check them; any difference refuses, and nothing is run or
// written. Recovery is in marker-crash.test.ts.
//
// Bugs these catch: a check that looks at columns only (a second primary key column lets a
// change have two markers; a case-insensitive digest column makes another digest compare
// equal); a check that misses the storage engine or triggers; init --replace that runs its
// CREATE ... IF NOT EXISTS over a table it did not make; a serve that starts anyway; an apply
// that writes before the check.
//
// Assumptions: A2, A7, A11, A-B3, A-B5 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '../helpers/chopmark.ts';
import { generalLogOf, markers, marks, rowsAsText } from './helpers/inspect.ts';
import type { TextConnection } from './helpers/mysql-server.ts';
import { APP_OWNER, freePort, PASSPHRASE, restartServe, runInit, startMysqlScenario, tokenFrom, unwrapped, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes (id, label) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 16) SELECT i, CONCAT('label ', i) FROM n;
`;

/** chopmark.applied exactly as init makes it: plan 6.5's four columns and the seal (design 28 after audit M2, DW-5). */
const APPLIED_DDL =
  'CREATE TABLE `chopmark`.`applied` (`change_id` VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, `digest` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, `approver` VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, `applied_at` DATETIME(6) NOT NULL, `mac` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL) ENGINE=InnoDB';

let s: MysqlScenario;
let second: string;
let secondPort: number;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.notes'] });
  // A second data directory for the same database, with no serve running on it.
  second = join(s.projectDir, 'second');
  secondPort = await freePort();
  const result = await initSecond();
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

after(async () => {
  await s?.stop();
});

function initSecond(replace = false) {
  return runInit(s.projectDir, {
    dir: second,
    tables: ['app.notes'],
    port: secondPort,
    url: s.appUrl,
    args: ['--role-prefix', 'second', ...(replace ? ['--replace'] : [])],
    clientConfig: null,
  });
}

/** The name MySQL gave the CHECK of chopmark.installation. */
async function installationCheck(db: TextConnection): Promise<string> {
  const names = await db.rows(
    "SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'installation' AND CONSTRAINT_TYPE = 'CHECK'",
  );
  assert.equal(names.length, 1, `the CHECK of chopmark.installation: ${JSON.stringify(names)}`);
  return names[0]![0]!;
}

const ALTERATIONS: { name: string; alter: (db: TextConnection) => Promise<string>; undo: (db: TextConnection) => Promise<string>; said: RegExp }[] = [
  {
    name: 'chopmark.applied made MyISAM',
    alter: async () => 'ALTER TABLE chopmark.applied ENGINE=MyISAM',
    undo: async () => 'ALTER TABLE chopmark.applied ENGINE=InnoDB',
    said: /chopmark\.applied is stored by MyISAM/,
  },
  {
    name: 'chopmark.installation made MyISAM',
    alter: async () => 'ALTER TABLE chopmark.installation ENGINE=MyISAM',
    undo: async () => 'ALTER TABLE chopmark.installation ENGINE=InnoDB',
    said: /chopmark\.installation is stored by MyISAM/,
  },
  {
    name: 'chopmark.applied made MEMORY',
    alter: async () => 'ALTER TABLE chopmark.applied ENGINE=MEMORY',
    undo: async () => 'ALTER TABLE chopmark.applied ENGINE=InnoDB',
    said: /chopmark\.applied is stored by MEMORY/,
  },
  {
    name: 'a trigger on chopmark.applied',
    alter: async () => 'CREATE TRIGGER chopmark.audit_marks AFTER INSERT ON chopmark.applied FOR EACH ROW SET @audited = 1',
    undo: async () => 'DROP TRIGGER chopmark.audit_marks',
    said: /chopmark\.applied has triggers \(audit_marks\)/,
  },
  {
    name: 'a trigger on chopmark.installation',
    alter: async () => 'CREATE TRIGGER chopmark.audit_install BEFORE UPDATE ON chopmark.installation FOR EACH ROW SET NEW.id = NEW.id',
    undo: async () => 'DROP TRIGGER chopmark.audit_install',
    said: /chopmark\.installation has triggers \(audit_install\)/,
  },
  {
    name: 'a column added to chopmark.applied',
    alter: async () => 'ALTER TABLE chopmark.applied ADD COLUMN note VARCHAR(10)',
    undo: async () => 'ALTER TABLE chopmark.applied DROP COLUMN note',
    said: /chopmark\.applied has a column Chopmark did not make: note/,
  },
  {
    name: 'another primary key on chopmark.applied (change id and digest, so one change could have two markers)',
    alter: async () => 'ALTER TABLE chopmark.applied DROP PRIMARY KEY, ADD PRIMARY KEY (change_id, digest)',
    undo: async () => 'ALTER TABLE chopmark.applied DROP PRIMARY KEY, ADD PRIMARY KEY (change_id)',
    said: /(indexes|constraints|primary key) of chopmark\.applied/,
  },
  {
    name: 'the digest column of chopmark.applied made case-insensitive (another digest would compare equal)',
    alter: async () => 'ALTER TABLE chopmark.applied MODIFY digest CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL',
    undo: async () => 'ALTER TABLE chopmark.applied MODIFY digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL',
    said: /column digest of chopmark\.applied is /,
  },
  {
    name: 'the CHECK of chopmark.installation dropped (a second installation row could be written)',
    alter: async (db) => `ALTER TABLE chopmark.installation DROP CHECK \`${await installationCheck(db)}\``,
    undo: async (db) => `ALTER TABLE chopmark.installation ADD CONSTRAINT \`${await installationCheck(db)}\` CHECK (\`only_row\` = 1)`,
    said: /constraints of chopmark\.installation/,
  },
];

let row = 0;
for (const a of ALTERATIONS) {
  test(`marker table, ${a.name}: init --replace, serve start and apply each refuse, saying so; nothing is run or written`, async () => {
    row++;
    const id = String(row);
    const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] });
    const undo = await a.undo(s.db);
    await s.db.exec(await a.alter(s.db));
    try {
      const configBefore = readFileSync(join(second, 'config.json'), 'utf8');
      const logBefore = (await generalLogOf(s.db, APP_OWNER)).length;
      const replaced = await initSecond(true);
      assert.equal(replaced.code, 1, `init --replace accepted it:\n${replaced.stdout}`);
      const said = unwrapped(replaced.stdout + replaced.stderr);
      assert.match(said, a.said);
      assert.match(said, /init will not run anything on it/);
      assert.match(said, /Nothing was changed/);
      // Nothing was run: no statement that writes, creates or grants reached the server from init's account.
      const ran = (await generalLogOf(s.db, APP_OWNER)).slice(logBefore).filter((e) => e.command === 'Query').map((e) => e.argument);
      assert.deepEqual(ran.filter((q) => /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|REPLACE|RENAME|SET\s+PASSWORD)\b/i.test(q)), []);
      assert.equal(readFileSync(join(second, 'config.json'), 'utf8'), configBefore, 'the data directory is as it was');

      const started = await startServer({ cwd: s.projectDir, dir: second, port: secondPort }).then(
        (server) => server,
        (error: Error) => error,
      );
      if (!(started instanceof Error)) {
        await started.stop();
        assert.fail('serve started on it');
      }
      assert.match(unwrapped(started.message), a.said);

      assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await s.agent.call('status', { change_id: proposal.change_id });
      assert.equal(status.status, 'not applied', `${status.status}: ${status.status_reason}`);
      assert.match(status.status_reason, a.said);
      assert.equal((await rowsAsText(s.db, 'app.notes')).find((r) => r.id === id)!.label, `label ${id}`);
      assert.deepEqual(await markers(s.db, proposal.change_id), []);
    } finally {
      await s.db.exec(undo);
    }
  });
}

test('marker table, chopmark.applied dropped: serve start and apply refuse, saying so; nothing is written', async () => {
  row++;
  const id = String(row);
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] });
  const grants = async () => (await s.db.rows("SHOW GRANTS FOR 'chopmark_writer'@'localhost'")).map((r) => r[0]);
  const grantsBefore = await grants();
  await s.db.exec('DROP TABLE chopmark.applied');
  try {
    const started = await startServer({ cwd: s.projectDir, dir: second, port: secondPort }).then(
      (server) => server,
      (error: Error) => error,
    );
    if (!(started instanceof Error)) {
      await started.stop();
      assert.fail('serve started with no marker table');
    }
    assert.match(unwrapped(started.message), /chopmark\.applied/);
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'not applied', `${status.status}: ${status.status_reason}`);
    assert.match(status.status_reason, /chopmark\.applied/);
    assert.equal((await rowsAsText(s.db, 'app.notes')).find((r) => r.id === id)!.label, `label ${id}`);
  } finally {
    // MySQL keeps table privileges when a table is dropped, so the table made again has the accounts' grants.
    await s.db.exec(APPLIED_DDL);
  }
  assert.deepEqual(await grants(), grantsBefore, 'the writer keeps its grants on the table made again');
});

test('marker table: as init made it again, each install refuses it until its own init --replace marks it again; then serve and apply work', async () => {
  // The table made again holds no mark (design 28 after audit M2, DW-5): one install's init --replace marks it for that install.
  const replaced = await initSecond(true);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  const sealed = (list: { change_id: string; digest: string; approver: string; mac: string | null }[]) =>
    list.every((m) => /^mark-[0-9a-f]{31}$/.test(m.change_id) && /^[0-9a-f]{64}$/.test(m.digest) && /^[0-9a-f]{64}$/.test(m.mac ?? '') && m.approver === 'chopmark init');
  const afterSecond = await marks(s.db);
  assert.equal(afterSecond.length, 1);
  assert.ok(sealed(afterSecond), JSON.stringify(afterSecond));
  const server = await startServer({ cwd: s.projectDir, dir: second, port: secondPort });
  await server.stop();
  // The first install's mark went with the dropped table: it does not trust the table, and writes nothing.
  row++;
  const refused = await s.agent.refusal('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(row) }, set: { label: 'changed' } }] });
  assert.match(refused, /chopmark\.applied does not hold the row init put in it to mark it as Chopmark's marker table/);
  // Its own init --replace marks it again, beside the other install's mark.
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const own = await runInit(s.projectDir, { dir: s.dataDir, tables: ['app.notes'], port: s.port, url: s.appUrl, args: ['--replace'] });
  assert.equal(own.code, 0, own.stdout + own.stderr);
  const both = await marks(s.db);
  assert.equal(both.length, 2);
  assert.ok(sealed(both), JSON.stringify(both));
  assert.ok(both.some((m) => m.change_id === afterSecond[0]!.change_id), 'the other install\'s mark is untouched');
  s.token = tokenFrom(s.projectDir);
  await restartServe(s);
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(row) }, set: { label: 'changed' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.equal((await markers(s.db, proposal.change_id)).length, 1);
});
