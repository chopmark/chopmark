// Twin of ../memory.test.ts on MySQL (engines plan 8.2 (a): "none, beyond fixtures").
// Design section 16.1, "Limits": what the database sends is bounded before Chopmark keeps it.
//   - A server's reply is held to a budget before it is read. Postgres's flood of parameter
//     messages has no MySQL form; MySQL's is a packet whose header claims the most a packet can
//     hold (0xFFFFFF bytes, so a chain of 16 MiB packets follows), answered by a fake server to
//     the first statement after a login on a proven channel (TLS checked against the test's
//     own authority). Chopmark must refuse it before it reads it all, and send nothing more.
//   - Every cell counts for at least a fixed overhead, so empty cells cannot slip under read's
//     byte limit.
//   - Catalog queries run under a byte budget (catalogMaxBytes): here a chosen table of 121
//     columns with long names, whose answer from information_schema is far over 3000 bytes.
//
// Bugs these catch: a client that allocates or reads a packet chain whole; empty cells that are
// free under readMaxBytes; a catalog answer read whole past catalogMaxBytes.
//
// Assumptions: A3, A5, A29, A34 (ASSUMPTIONS.md); A-A6 (fragment of group A).

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeCertificates } from '../helpers/certs.ts';
import { runCli } from '../helpers/chopmark.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { scratchDir } from './helpers/mysql-server.ts';
import { PASSPHRASE, serveRefuses, startMysqlScenario, unwrapped, type MysqlScenario } from './helpers/scenario.ts';

const WIDE_COLUMNS = Array.from({ length: 120 }, (_, i) => `a_column_with_a_rather_long_name_number_${String(i).padStart(3, '0')}`);

const SCHEMA = `
CREATE TABLE thousand (id INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO thousand (id) WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 1000) SELECT i FROM g;
CREATE TABLE wide (id INT PRIMARY KEY, ${WIDE_COLUMNS.map((c) => `\`${c}\` VARCHAR(10)`).join(', ')}) ENGINE=InnoDB;
INSERT INTO wide (id) VALUES (1);
CREATE TABLE empties (id INT PRIMARY KEY, ${Array.from({ length: 100 }, (_, i) => `c${i} VARCHAR(1) NOT NULL DEFAULT ''`).join(', ')}) ENGINE=InnoDB;
INSERT INTO empties (id) SELECT id FROM thousand;
`;

let s: MysqlScenario;
let work: string;

before(async () => {
  work = scratchDir();
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.thousand', 'app.wide', 'app.empties'],
    serveEnv: { CHOPMARK_LIMIT_READ_MAX_BYTES: '20000' },
  });
});

after(async () => {
  await s?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

test('limits (MySQL): a server that answers with a packet chain far over the budget is refused before it is kept; Chopmark sends nothing more', async () => {
  const certs = makeCertificates(work);
  const fake = new FakeMysql('fast-ok', { tls: certs.server, afterLogin: 'huge-packet', hugeBytes: 64 * 1024 * 1024 });
  const port = await fake.start();
  try {
    const url = `mysql://owner:owner-secret-for-the-flood@127.0.0.1:${port}/app?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(certs.ca)}`;
    const result = await runCli(['init', '--dir', join(work, 'flood'), '--tables', 'app.t', '--apply'], {
      cwd: work,
      env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
      timeoutMs: 60_000,
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    // The login got as far as a statement, over the verified channel.
    assert.ok(fake.events.includes('tls'), `no TLS: ${fake.events.join(' | ')}`);
    const queries = fake.events.filter((e) => e.startsWith('query '));
    assert.equal(queries.length, 1, `Chopmark went on after the oversized reply: ${fake.events.join(' | ')}`);
    assert.ok(fake.hugeBytesSent < 16 * 1024 * 1024, `Chopmark read ${fake.hugeBytesSent} bytes of the 64 MiB chain before refusing`);
    assert.match(unwrapped(result.stderr), /bytes/);
    assert.doesNotMatch(result.stdout + result.stderr, /owner-secret-for-the-flood/);
  } finally {
    await fake.stop();
  }
});

// Sixth round (ruling R3-1, the narrow read): the empty cells were literals in the items (`'' AS
// c0`), now refused before any connection; they are now 100 stored empty texts per row of
// app.empties, 1000 rows, selected by name.
// Eighth round (dispute R-5; ruling R4-1): a read takes at most 32 written items, so the 100 columns
// cannot be named one by one any more. `*` is one written item (A-R7-1) and gives the same 100
// empty cells per row, with the id before them; a second read names 31 of them, the most that fit
// beside nothing else under the limit of 32 (31 x 1000 empty cells are still over the byte limit).
// Fails when: empty cells cost nothing against readMaxBytes, so 1000 rows of 100 empty cells pass a limit of 20000 bytes.
test("limits: empty cells count toward read's byte limit, so a query of many empty columns is cut", async () => {
  const star = await s.agent.call('read', { sql: 'SELECT * FROM app.empties ORDER BY id LIMIT 1000' });
  assert.equal(star.truncated, true, `${star.rows.length} rows of 100 empty cells came back, not cut, under a limit of 20000 bytes`);
  assert.ok(star.rows.length > 0 && star.rows.length < 1000, `${star.rows.length} rows`);
  assert.equal(star.rows[0].length, 101, 'the id and the 100 empty cells');
  assert.ok(star.rows.every((row: string[]) => row.slice(1).every((cell) => cell === '')));
  assert.match(star.note, /Only the first \d+ rows are shown/);
  // No id among the items: every cell of the answer is empty, and the read is still cut.
  const columns = Array.from({ length: 31 }, (_, i) => `c${i}`).join(', ');
  const read = await s.agent.call('read', { sql: `SELECT ${columns} FROM app.empties ORDER BY id LIMIT 1000` });
  assert.equal(read.truncated, true, `${read.rows.length} rows of 31 empty cells came back, not cut, under a limit of 20000 bytes`);
  assert.ok(read.rows.length > 0 && read.rows.length < 1000, `${read.rows.length} rows`);
  assert.equal(read.rows[0].length, 31);
  assert.ok(read.rows.every((row: string[]) => row.every((cell) => cell === '')));
  assert.match(read.note, /Only the first \d+ rows are shown/);
});

test('limits: a catalog answer larger than catalogMaxBytes is refused, not kept (serve does not start on it)', async () => {
  // What information_schema holds about app.wide alone is far over 3000 bytes.
  const size = Number(await s.db.value("SELECT SUM(LENGTH(COLUMN_NAME) + LENGTH(COLUMN_TYPE)) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'wide'"));
  assert.ok(size > 6000, `${size} bytes`);
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const result = await serveRefuses(s.projectDir, s.dataDir, s.port, { CHOPMARK_LIMIT_CATALOG_MAX_BYTES: '3000' });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /catalogMaxBytes/);
  assert.doesNotMatch(result.stdout, /Review page:/);
});
