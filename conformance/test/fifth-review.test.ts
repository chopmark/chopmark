// Design section 19 (slice 7, the fifth outside review), the items that are
// not about the review page's connections (those are in web-kept.test.ts):
//   - item 2: init builds and reads back the roles' connection strings before
//     any SQL is committed; a string Chopmark would refuse stops init with
//     nothing changed. The review's case: sslmode=prefer to this machine, with
//     a per-user root certificate file (~/.postgresql/root.crt) present.
//   - item 6: when apply's rows pass maxImageBytes, the message names the limit,
//     not what was left of it.

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, runCli, startServer } from './helpers/chopmark.ts';
import { makeCertificates } from './helpers/certs.ts';
import { createAppDatabase } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'one'), (2, 'two');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'] });
});

after(async () => {
  await s?.stop();
});

test('init: sslmode=prefer with a per-user root certificate file stops init before any SQL is committed; the database is untouched', async () => {
  const freshUrl = await createAppDatabase(s.cluster, 'fresh', SCHEMA);
  const work = join(s.cluster.dir, 'item2');
  mkdirSync(join(work, 'certs'), { recursive: true });
  const certs = makeCertificates(join(work, 'certs'));
  // A home folder holding ~/.postgresql/root.crt, for init's process only.
  const home = join(work, 'home');
  mkdirSync(join(home, '.postgresql'), { recursive: true });
  copyFileSync(certs.ca, join(home, '.postgresql', 'root.crt'));
  const dir = join(work, 'chopmark');
  const result = await runCli(['init', '--dir', dir, '--role-prefix', 'pref', '--tables', 'public.notes', '--apply'], {
    cwd: work,
    env: { HOME: home, CHOPMARK_DATABASE_URL: `${freshUrl}?sslmode=prefer`, CHOPMARK_PASSPHRASE: PASSPHRASE },
    timeoutMs: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 1, output);
  assert.doesNotMatch(result.stdout, /are in place/, `init committed the SQL, then stopped: ${result.stderr.trim()}`);
  assert.match(unwrapped(result.stderr), /^chopmark: .*sslmode=prefer/m);
  assert.match(unwrapped(result.stderr), /root\.crt/);
  assert.match(unwrapped(result.stderr), /Nothing was changed\./);

  const db = await s.cluster.connect('fresh');
  try {
    const roles = await db.query("SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('pref_reader', 'pref_writer')");
    assert.deepEqual(roles.rows, [], 'init left roles behind');
    const schema = await db.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'chopmark'");
    assert.equal(schema.rowCount, 0, 'init left the schema chopmark behind');
  } finally {
    await db.end();
  }
  assert.equal(existsSync(join(dir, 'config.json')), false, 'init wrote a configuration');

  // The same command without the per-user file sets Chopmark up: the refusal came from that file.
  const emptyHome = join(work, 'empty-home');
  mkdirSync(emptyHome);
  const ok = await runCli(['init', '--dir', join(work, 'chopmark-2'), '--role-prefix', 'pref2', '--tables', 'public.notes', '--apply'], {
    cwd: work,
    env: { HOME: emptyHome, CHOPMARK_DATABASE_URL: `${freshUrl}?sslmode=prefer`, CHOPMARK_PASSPHRASE: PASSPHRASE },
    timeoutMs: 60_000,
  });
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
});

test('apply: rows that come out larger than maxImageBytes are refused with the real limit, not what was left of it', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Edit note 1.', operations: [{ key: { id: '1' }, set: { body: 'edited' } }] });
  // The before-image's size, counted as interface section 9 says: each cell's bytes and 2, a null 4.
  const row = (await rowsAsText(s.db, 'notes')).find((r) => r.id === '1')!;
  const beforeBytes = Object.values(row).reduce((n, cell) => n + (cell === null ? 4 : Buffer.byteLength(cell) + 2), 0);
  // Start again with a limit the before-image fills exactly, so nothing is left for the after-image.
  await s.agent.close();
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: String(beforeBytes) } });
  const browser = await Browser.unlocked(s.port, PASSPHRASE);
  assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const view = await browser.changeJson(proposal.change_id);
  assert.equal(view.status, 'not applied', JSON.stringify(view).slice(0, 500));
  const said = JSON.stringify(view);
  assert.doesNotMatch(said, /limit of 0 bytes/);
  assert.match(said, new RegExp(`limit of ${beforeBytes} bytes`));
  assert.equal((await rowsAsText(s.db, 'notes')).find((r) => r.id === '1')!.body, 'one', 'the row was written');
});
