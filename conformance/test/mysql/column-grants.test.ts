// The writer's UPDATE grant is column-level (ruling on audit M2-9, design 28 `grants.rs`): init
// grants UPDATE only on the columns an update may write, so the database itself refuses a write
// to a key, an indexed or a generated column, whatever Chopmark's own checks do. This file logs
// in as the writer account directly, with the password init put in config.json.
//
//   MY-COLGRANT-01  SHOW GRANTS: the writer's line names the changeable column only;
//   MY-COLGRANT-02  as the writer: an UPDATE of the primary key, of a unique-indexed column, of a
//                   plainly indexed column and of a generated column is refused by the server
//                   with error 1143; an UPDATE of the changeable column is allowed (in a
//                   transaction, rolled back, the row as it was).
//
// Bugs these catch: init granting UPDATE on the whole table again (the database would let a
// write reach the key); a column list that holds an indexed or a generated column; a column
// list that leaves out the changeable column (every update refused).
//
// Assumptions: A2, A-T4 (ASSUMPTIONS.md, "Fourth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openTransactions, rowArrays } from './helpers/inspect.ts';
import { textConnection, type TextConnection } from './helpers/mysql-server.ts';
import { readConfig, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (
  id INT PRIMARY KEY,
  code VARCHAR(20) NOT NULL,
  tag VARCHAR(20) NOT NULL,
  v VARCHAR(20) NOT NULL,
  g VARCHAR(41) AS (CONCAT(code, '-', v)) VIRTUAL,
  UNIQUE KEY by_code (code),
  KEY by_tag (tag)
) ENGINE=InnoDB;
INSERT INTO t (id, code, tag, v) VALUES (1, 'c1', 't1', 'one'), (2, 'c2', 't2', 'two');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'] });
});

after(async () => {
  await s?.stop();
});

/** A session as Chopmark's writer account, with the password init wrote in the configuration. */
async function writerConnection(): Promise<TextConnection> {
  const url = new URL(readConfig(s.dataDir).writerUrl);
  return textConnection({ socketPath: url.searchParams.get('socket')!, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
}

const ROWS = [
  ['1', 'c1', 't1', 'one', 'c1-one'],
  ['2', 'c2', 't2', 'two', 'c2-two'],
];

test('MY-COLGRANT-01: init grants the writer UPDATE on the changeable column only: not the key, not an indexed column, not a generated one', async () => {
  const grants = (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!).filter((g) => g.includes(' ON `app`.'));
  assert.deepEqual(grants, ['GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`t` TO `chopmark_writer`@`localhost`']);
  // The column privileges as the server keeps them: one row, UPDATE on v.
  assert.deepEqual(
    await s.db.rows(`SELECT column_name, privilege_type FROM information_schema.COLUMN_PRIVILEGES WHERE grantee = '''${WRITER}''@''localhost''' AND table_schema = 'app' ORDER BY column_name, privilege_type`),
    [['v', 'UPDATE']],
  );
});

test('MY-COLGRANT-02: as the writer, the server refuses an UPDATE of the key, of an indexed column and of a generated column with error 1143, and allows one of the changeable column', async () => {
  const writer = await writerConnection();
  try {
    assert.deepEqual(await writer.rows('SELECT CURRENT_USER()'), [[`${WRITER}@localhost`]]);
    await writer.exec('START TRANSACTION');
    const refused: [string, string][] = [
      ["UPDATE app.t SET id = 9 WHERE id = 1", 'id'],
      ["UPDATE app.t SET code = 'c9' WHERE id = 1", 'code'],
      ["UPDATE app.t SET tag = 't9' WHERE id = 1", 'tag'],
      ["UPDATE app.t SET g = 'x' WHERE id = 1", 'g'],
    ];
    assert.equal(refused.length, 4);
    for (const [sql, column] of refused) {
      await assert.rejects(writer.exec(sql), (e: { errno?: number; message?: string }) => {
        assert.equal(e.errno, 1143, `${sql}: ${e.message}`);
        assert.equal(e.message, `UPDATE command denied to user '${WRITER}'@'localhost' for column '${column}' in table 't'`);
        return true;
      });
    }
    // The changeable column: allowed, seen inside the transaction, then rolled back.
    const done = await writer.exec("UPDATE app.t SET v = 'changed' WHERE id = 1");
    assert.equal(done.affectedRows, 1);
    assert.deepEqual(await writer.rows('SELECT v, g FROM app.t WHERE id = 1'), [['changed', 'c1-changed']]);
    await writer.exec('ROLLBACK');
  } finally {
    await writer.end();
  }
  assert.deepEqual(await rowArrays(s.db, 'app.t'), ROWS);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
});
