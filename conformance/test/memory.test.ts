// Design section 16.1, "Limits" (second review, new defect 5 and finding 9):
// what the database sends is bounded before Chopmark keeps it.
//   - Parameter messages from the server are capped in number and size.
//   - Every cell counts for at least a fixed overhead, so empty cells cannot
//     slip under read's byte limit.
//   - Catalog queries run under a byte budget (catalogMaxBytes).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import { FakePostgres } from './helpers/fake-postgres.ts';
import { PASSPHRASE, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE parent (id integer PRIMARY KEY, v text);
INSERT INTO parent VALUES (1, 'x');
DO $$ BEGIN
  FOR i IN 1..60 LOOP
    EXECUTE format('CREATE TABLE child_with_a_longer_name_%s (id integer PRIMARY KEY, parent_id integer CONSTRAINT child_with_a_longer_name_%s_parent REFERENCES parent (id))', i, i);
  END LOOP;
END $$;
`;

let s: Scenario;
let work: string;

before(async () => {
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.parent'],
    serveEnv: { CHOPMARK_LIMIT_READ_MAX_BYTES: '20000' },
  });
});

after(async () => {
  await s?.stop();
  rmSync(work, { recursive: true, force: true });
});

test('limits: thousands of different parameter messages from the server are refused, not kept; Chopmark sends nothing more', async () => {
  const password = 'owner-secret-for-the-flood';
  const fake = new FakePostgres('parameter-flood', { password, parameters: 5000 });
  const port = await fake.start();
  try {
    const result = await runCli(['init', '--dir', join(work, 'flood'), '--tables', 'public.t', '--apply'], {
      cwd: work,
      env: { CHOPMARK_DATABASE_URL: `postgres://owner:${password}@127.0.0.1:${port}/app`, CHOPMARK_PASSPHRASE: PASSPHRASE },
      timeoutMs: 30_000,
    });
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.includes('sasl response'), `the login did not get that far: ${fake.events.join(' | ')}`);
    assert.ok(!fake.events.some((e) => e.startsWith('query ')), `Chopmark kept the parameter messages and went on: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /parameter/);
  } finally {
    await fake.stop();
  }
});

test('limits: empty cells count toward read\'s byte limit, so a query of many empty columns is cut', async () => {
  const columns = Array.from({ length: 100 }, (_, i) => `'' AS c${i}`).join(', ');
  const read = await s.agent.call('read', { sql: `SELECT ${columns} FROM pg_catalog.generate_series(1, 1000)` });
  assert.equal(read.truncated, true, `${read.rows.length} rows of 100 empty cells came back, not cut, under a limit of 20000 bytes`);
  assert.ok(read.rows.length < 1000);
  assert.match(read.note, /Only the first \d+ rows are shown/);
});

test('limits: a catalog answer larger than catalogMaxBytes is refused, not kept (serve does not start on it)', async () => {
  // public.parent is referenced by 60 foreign keys; their definitions alone are well over 3000 bytes.
  await s.server.stop();
  const result = await runCli(['serve', '--dir', s.dataDir, '--port', String(s.port)], {
    cwd: s.projectDir,
    env: { CHOPMARK_LIMIT_CATALOG_MAX_BYTES: '3000' },
    timeoutMs: 15_000,
  }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
  assert.notEqual(result.code, -1, `serve read the whole catalog answer and kept running: ${result.stderr.slice(0, 300)}`);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /catalogMaxBytes/);
  assert.doesNotMatch(result.stdout, /Review page:/);
});
