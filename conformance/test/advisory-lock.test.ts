// Design section 17 (third review), "the advisory lock key must not be
// guessable by the agent". Apply and recovery take a transaction-level
// advisory lock whose key was derived from the change id alone, which the
// agent knows; and advisory locks can be taken through read. So the agent
// could hold the key while a person approves, and the apply would end "not
// applied" after its lock timeout. The key is now derived from the change id
// and a secret kept with the configuration, which the agent never sees; and
// read refuses statements that call the advisory lock functions (a courtesy,
// not a boundary: the key is what protects the apply).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { textTypes } from './helpers/cluster.ts';
import { PASSPHRASE, changeFiles, startScenario, tokenFrom, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE accounts (id integer PRIMARY KEY, owner text NOT NULL);
INSERT INTO accounts SELECT g, 'owner ' || g FROM generate_series(1, 5) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.accounts'] });
});

after(async () => {
  await s?.stop();
});

/** The key derived from the change id alone, as before this slice: SHA-256 of "chopmark apply <id>", 64 bits, signed. */
function guessableKey(id: string): string {
  return BigInt.asIntN(64, BigInt('0x' + createHash('sha256').update(`chopmark apply ${id}`).digest('hex').slice(0, 16))).toString();
}

const config = () => JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));

async function propose(id: string, owner: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.accounts', reason: 'Move the account to its new owner.', operations: [{ key: { id }, set: { owner } }] })).change_id;
}

test('advisory lock: an agent that holds the key it can work out from the change id does not delay the apply', async () => {
  const id = await propose('1', 'new owner 1');
  // Everything read can do, the reader role can do on its own connection: take the lock and keep it.
  const reader = new pg.Client({ connectionString: config().readerUrl, types: textTypes });
  reader.on('error', () => {});
  await reader.connect();
  try {
    await reader.query('SELECT pg_catalog.pg_advisory_lock($1::pg_catalog.int8)', [guessableKey(id)]);
    const started = Date.now();
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: id });
    assert.equal(status.status, 'applied', `${status.status} after ${Date.now() - started} ms: ${status.status_reason}`);
  } finally {
    await reader.end().catch(() => {});
  }
});

test('advisory lock: through read, the agent cannot hold the key while a person approves', async () => {
  const id = await propose('2', 'new owner 2');
  const holding = s.agent.raw('read', { sql: `SELECT pg_catalog.pg_advisory_xact_lock(${guessableKey(id)}), pg_catalog.pg_sleep(4)` });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const read = await holding;
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied', `${status.status}: ${status.status_reason} (the read: ${read.isError ? 'refused' : 'ran'}: ${read.text.slice(0, 200)})`);
});

test('advisory lock: read refuses the advisory lock functions, however they are written', async () => {
  const ran: string[] = [];
  for (const sql of [
    'SELECT pg_catalog.pg_advisory_xact_lock(1)',
    'select PG_TRY_ADVISORY_LOCK(1, 2)',
    'SELECT pg_catalog."pg_advisory_lock_shared"(7)',
    'SELECT pg_advisory_unlock_all()',
  ]) {
    const result = await s.agent.raw('read', { sql });
    if (!result.isError) ran.push(`${sql}: ${result.text.slice(0, 80)}`);
    else assert.match(result.text, /advisory lock/, sql);
  }
  assert.deepEqual(ran, []);
  // A query that only names the word is not refused.
  assert.deepEqual((await s.agent.call('read', { sql: "SELECT 'pg_advisory notes' AS advisory_note" })).rows, [['pg_advisory notes']]);
});

test('advisory lock: the secret is kept in config.json (mode 0600) and is never shown to the agent or printed', async () => {
  const secret: unknown = config().lockSecret;
  assert.equal(typeof secret, 'string', `config.json has no lockSecret: ${Object.keys(config()).join(', ')}`);
  assert.match(secret as string, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(statSync(join(s.dataDir, 'config.json')).mode & 0o777, 0o600);
  const id = await propose('3', 'new owner 3');
  const seen = [
    JSON.stringify(await s.agent.call('describe', {})),
    JSON.stringify(await s.agent.call('status', { change_id: id })),
    JSON.stringify(changeFiles(s.dataDir)),
    s.server.output(),
    s.initOutput,
  ].join('\n');
  assert.ok(!seen.includes(secret as string), 'the secret was shown');
});

test('advisory lock: init --replace on the same database keeps the secret', async () => {
  const secret = config().lockSecret;
  assert.equal(typeof secret, 'string', 'config.json has no lockSecret');
  await s.agent.close();
  await s.server.stop();
  const result = await runCli(
    ['init', '--replace', '--dir', s.dataDir, '--tables', 'public.accounts', '--port', String(s.port), '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply'],
    { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(!(result.stdout + result.stderr).includes(secret));
  assert.equal(config().lockSecret, secret);
  s.token = tokenFrom(s.projectDir);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
});

test('advisory lock: a configuration made before this slice, without a secret, gets one when serve starts, and serve says so', async () => {
  await s.agent.close();
  await s.server.stop();
  const old = config();
  delete old.lockSecret;
  writeFileSync(join(s.dataDir, 'config.json'), JSON.stringify(old, null, 2) + '\n');
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const made = config().lockSecret;
  assert.match(String(made), /^[A-Za-z0-9_-]{43}$/, 'serve did not make a secret');
  assert.match(s.server.output().replace(/\s+/g, ' '), /had no secret for the keys of the database locks apply takes/);
  assert.ok(!s.server.output().includes(made));
  assert.equal(statSync(join(s.dataDir, 'config.json')).mode & 0o777, 0o600);
  // And it is used: a change goes through.
  const id = await propose('4', 'new owner 4');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
});
