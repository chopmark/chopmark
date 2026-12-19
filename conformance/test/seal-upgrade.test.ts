// Ruling P2-2 (P2-rulings-postgres-0.4.0.md), existing installations: the table release 0.3.0
// made has no column for the seal. Until `init --replace` adds it, serve starts and works under the
// released rule (a marker row's digest alone) and says so, once at start and on the Database page,
// naming the step. `init --replace` adds the column and changes nothing else in the table; rows
// already there stay. A change whose attempt on record was made without sealing keeps the released
// rule, also after the column is added (the record says how its attempt was made, not the
// program's version). Written by the test author before the build (engines/T12/RULINGS-T12.md,
// section 2).
//
// The release binary: CHOPMARK_TEST_RELEASE_030, by default ~/.cache/chopmark-test/chopmark-0.3.0
// (tools/README-refactor-proof.md says where it came from). Without it every case is skipped and
// says why. The build under test: CHOPMARK_TEST_COMMAND, as everywhere.
//
//   PG-P22-U1  0.3.0's install (one change applied, one whose reply to COMMIT was lost, one
//              pending), served by the build: it starts on the old shape and says the sentence once;
//              the Database page says it; recovery settles the lost one as applied by the released
//              rule; the pending one applies with a marker row without a seal and an attempt that
//              does not say it was sealed; a lost reply now settles by the released rule too
//   PG-P22-U2  init --replace adds the column and changes nothing else: every other column,
//              constraint, grant and owner of chopmark.applied, every row, chopmark.installation
//   PG-P22-U3  after it, serve says nothing about the seal, and a new change's row is sealed
//   PG-P22-U4  a 0.3.0 change whose reply was lost, still unknown when init --replace adds the
//              column: recovery settles it by the released rule (applied), and its row keeps no seal
//   PG-P22-U5  a change 0.3.0 proposed, still pending when init --replace adds the column: approved
//              under the build, it applies, with a sealed attempt and a sealed marker row (the same
//              change approved before init --replace applies by the released rule: PG-P22-U1)
//   PG-PA1-01  (Addendum 1, A1) an installation the build served without init --replace can still be
//              served by 0.3.0, which loads its records and applies a change
//   PG-PA1-02  (A1) after init --replace under the build, 0.3.0 refuses the database, with the words
//              measured (engines/T12/ev/a-fix8.jsonl): the earlier version's refusal is the expected
//              result
//
// Addendum 1 also changes U1 (A2: a row written for a pending change is never proof, also in the old
// shape) and U2 (A3: the configuration records that the installation is sealed).
//
// Assumptions: ASSUMPTIONS.md, "Fourteenth round".

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type pg from 'pg';
import { Browser, connectAgent, runCli, startServer, waitFor, type Agent, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { FaultProxy } from './helpers/proxy.ts';
import { PASSPHRASE, tokenFrom } from './helpers/scenario.ts';

const RELEASE_030 = process.env.CHOPMARK_TEST_RELEASE_030?.trim() || join(homedir(), '.cache', 'chopmark-test', 'chopmark-0.3.0');
const BUILD = process.env.CHOPMARK_TEST_COMMAND ?? '';
const SKIP = existsSync(RELEASE_030) ? false : `no release 0.3.0 binary at ${RELEASE_030} (set CHOPMARK_TEST_RELEASE_030)`;
const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers SELECT g, 'free' FROM pg_catalog.generate_series(1, 10) g;
`;
const UNSEALED = "chopmark.applied has no column for Chopmark's seal, so the marker rows Chopmark writes now carry none and prove a change applied by their digest alone, as in release 0.3.0, until chopmark init --replace (with the same --dir) adds the column.";
const ADD_COLUMN = 'ALTER TABLE chopmark.applied ADD COLUMN IF NOT EXISTS mac pg_catalog.text';
const APPLIED_BY_RECOVERY = 'Applied. The reply to COMMIT was lost; recovery took the change lock and found the marker row.';
/** Release 0.3.0's refusal of a marker table with the seal column (standard error; nothing on standard output). */
const REFUSAL_030 =
  'chopmark: chopmark.applied and chopmark.installation are not as init made them, so Chopmark will not start:\n  NO:  chopmark.applied has a column Chopmark did not make: mac.\nTo put them right, an administrator can run:\n  ALTER TABLE chopmark.applied DROP COLUMN mac;\nWhether a change was applied is read from these tables, so they must be ordinary, logged tables with their columns and constraints, and no triggers, rules or row security.\n';
const LOOK = 'A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.';
const UNSEALED_NO_ATTEMPT = `chopmark.applied holds a row for this change that does not carry the seal this installation makes now, and this record shows no attempt to apply it, so whether the change was written is not known. Chopmark left that row as it is. ${LOOK}`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

const flat = (text: string) => text.replace(/’/g, "'").replace(/\s+/g, ' ');
const pageText = (html: string) => flat(html.replace(/<[^>]*>/g, ' ').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'));

interface Install {
  cluster: Cluster;
  proxy: FaultProxy;
  appUrl: string;
  proxied: string;
  project: string;
  dir: string;
  port: number;
  db: pg.Client;
}
const installs: Install[] = [];
let running: { server: RunningServer; agent: Agent; browser: Browser } | null = null;

after(async () => {
  await stopServe();
  for (const i of installs) {
    await i.db.end().catch(() => {});
    await i.proxy.stop();
    i.cluster.stop();
  }
});

/** Runs `binary` (release 0.3.0 or the build under test) for what `work` does. */
async function as<T>(binary: string, work: () => Promise<T>): Promise<T> {
  const before = process.env.CHOPMARK_TEST_COMMAND;
  process.env.CHOPMARK_TEST_COMMAND = binary;
  try {
    return await work();
  } finally {
    if (before === undefined) delete process.env.CHOPMARK_TEST_COMMAND;
    else process.env.CHOPMARK_TEST_COMMAND = before;
  }
}

async function install(binary: string): Promise<Install> {
  const cluster = await startCluster();
  const appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  const proxy = new FaultProxy(cluster.port);
  const proxyPort = await proxy.start();
  const project = join(cluster.dir, 'project');
  mkdirSync(project, { recursive: true });
  const inst: Install = { cluster, proxy, appUrl, proxied: appUrl.replace(`:${cluster.port}/`, `:${proxyPort}/`), project, dir: join(project, '.chopmark'), port: await freePort(), db: await cluster.connect('app') };
  installs.push(inst);
  const init = await as(binary, () => runInit(inst, []));
  assert.equal(init.code, 0, `init by ${binary}: ${init.stdout}${init.stderr}`);
  return inst;
}

function runInit(inst: Install, extra: string[]) {
  return runCli(
    ['init', '--dir', inst.dir, '--tables', 'public.customers', '--port', String(inst.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(inst.project, '.mcp.json'), '--apply', ...extra],
    { cwd: inst.project, env: { CHOPMARK_DATABASE_URL: inst.proxied, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

async function serve(binary: string, inst: Install): Promise<{ server: RunningServer; agent: Agent; browser: Browser }> {
  await stopServe();
  running = await as(binary, async () => {
    const server = await startServer({ cwd: inst.project, dir: inst.dir, port: inst.port, env: SERVE_ENV });
    return { server, agent: await connectAgent(server.base, tokenFrom(inst.project)), browser: await Browser.unlocked(inst.port, PASSPHRASE) };
  });
  return running;
}

async function stopServe(): Promise<void> {
  if (!running) return;
  await running.agent.close().catch(() => {});
  await running.server.stop();
  running = null;
}

const propose = async (r: { agent: Agent }, id: number, plan: string): Promise<string> =>
  (await r.agent.call('propose', { table: 'public.customers', reason: `Customer ${id} moves to ${plan}.`, operations: [{ key: { id: String(id) }, set: { plan } }] })).change_id;

/** Approves `id` while its COMMIT is held and new connections go nowhere: the apply ends unknown and recovery cannot reach the database; then the COMMIT is let through. As capture-upgrade.mjs does for REF-5. */
async function loseTheReply(inst: Install, r: { agent: Agent; browser: Browser }, id: string): Promise<void> {
  const nowhere = await freePort();
  const fired = inst.proxy.arm('COMMIT', 'hold').then((info) => {
    inst.proxy.retarget(nowhere);
    return info;
  });
  assert.equal((await r.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  await waitFor('the outcome saved as unknown', async () => ((await r.agent.call('status', { change_id: id })).status === 'unknown' ? true : undefined));
  inst.proxy.release('forward');
  await waitFor('the held COMMIT to commit', async () => ((await inst.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n === '1' ? true : undefined));
  assert.equal((await r.agent.call('status', { change_id: id })).status, 'unknown');
}

const record = (inst: Install, id: string) => JSON.parse(readFileSync(join(inst.dir, 'changes', `${id}.json`), 'utf8'));
const hasSealColumn = async (inst: Install) => (await inst.db.query("SELECT count(*)::text AS n FROM pg_attribute WHERE attrelid = 'chopmark.applied'::regclass AND attname = 'mac' AND NOT attisdropped")).rows[0].n === '1';

async function settled(r: { agent: Agent }, id: string): Promise<any> {
  return waitFor('recovery', async () => {
    const st = await r.agent.call('status', { change_id: id });
    return st.status === 'unknown' ? undefined : st;
  });
}

/** chopmark.applied as the catalog describes it, and its rows. */
async function applied(inst: Install) {
  const shape = (
    await inst.db.query(
      "SELECT pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull || ' ' || COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '-'), ', ' ORDER BY a.attnum) AS columns, (SELECT pg_catalog.string_agg(pg_catalog.pg_get_constraintdef(c.oid), ', ' ORDER BY 1) FROM pg_constraint c WHERE c.conrelid = 'chopmark.applied'::regclass) AS constraints, (SELECT pg_catalog.string_agg(pg_catalog.pg_get_indexdef(i.indexrelid), ', ') FROM pg_index i WHERE i.indrelid = 'chopmark.applied'::regclass) AS indexes, (SELECT c.relacl::text || ' ' || pg_catalog.pg_get_userbyid(c.relowner) || ' ' || c.relpersistence::text FROM pg_class c WHERE c.oid = 'chopmark.applied'::regclass) AS table FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = 'chopmark.applied'::regclass AND a.attnum > 0 AND NOT a.attisdropped",
    )
  ).rows[0];
  const rows = (await inst.db.query('SELECT change_id, digest, approver, applied_at::text, xact_id::text FROM chopmark.applied ORDER BY change_id')).rows;
  const installation = (await inst.db.query('SELECT id, created_at::text FROM chopmark.installation')).rows;
  return { shape, rows, installation };
}

// ---- install X: made by 0.3.0, served by the build before and after init --replace ------------------------

let x: Install;
let lost030 = '';
let pending030 = '';

test('PG-P22-U1 (P2-2): 0.3.0\'s install served by the build before init --replace: it starts, says the sentence once and on the Database page, and settles and applies by the released rule', { skip: SKIP }, async () => {
  x = await install(RELEASE_030);
  const old = await serve(RELEASE_030, x);
  const appliedBy030 = await propose(old, 1, 'pro');
  assert.equal((await old.browser.decide(appliedBy030, 'approve', PASSPHRASE)).status, 303);
  lost030 = await propose(old, 2, 'team');
  pending030 = await propose(old, 3, 'pro');
  await loseTheReply(x, old, lost030);
  await stopServe();
  x.proxy.retarget(x.cluster.port);
  assert.equal(await hasSealColumn(x), false, "0.3.0's table has no seal column");

  const r = await serve(BUILD, x);
  const out = flat(r.server.output());
  assert.equal(out.split(UNSEALED).length - 1, 1, `serve says the sentence once at start:\n${r.server.output()}`);
  assert.ok(out.indexOf(UNSEALED) < out.indexOf('Review page:'), 'before the ready line');
  const database = await r.browser.get(r.browser.path('/database'));
  assert.equal(database.status, 200);
  assert.ok(pageText(database.text).includes(UNSEALED), 'the Database page says the sentence');
  const databaseText = pageText(database.text);
  // The lost one: the released rule, the digest alone.
  const lost = await settled(r, lost030);
  assert.equal(lost.status, 'applied', JSON.stringify(lost));
  assert.equal(lost.status_reason, APPLIED_BY_RECOVERY);
  // The pending one applies; its row has no seal column, its attempt does not say it was sealed.
  assert.equal((await r.browser.decide(pending030, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await r.agent.call('status', { change_id: pending030 })).status, 'applied');
  assert.ok(!('markerSealed' in record(x, pending030).attempt), 'an attempt made without the seal column is written as 0.3.0 wrote it');
  // A reply lost now, on the old shape, settles by the released rule too.
  const now = await propose(r, 4, 'team');
  await loseTheReply(x, r, now);
  x.proxy.retarget(x.cluster.port);
  const settledNow = await settled(r, now);
  assert.equal(settledNow.status, 'applied', JSON.stringify(settledNow));
  assert.ok(!('markerSealed' in record(x, now).attempt));
  // Addendum 1, A2: in the old shape too, a row written for a pending change is never proof.
  const forged = await propose(r, 7, 'forged');
  const digest: string = (await r.browser.changeJson(forged)).digest;
  const writer = JSON.parse(readFileSync(join(x.dir, 'config.json'), 'utf8')).writerUrl;
  const { default: pgModule } = await import('pg');
  const w = new pgModule.Client({ connectionString: writer });
  w.on('error', () => {});
  await w.connect();
  await w.query('INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)', [forged, digest, 'nobody']);
  await w.end();
  assert.equal((await r.browser.decide(forged, 'approve', PASSPHRASE)).status, 303);
  const judged = await r.agent.call('status', { change_id: forged });
  assert.equal(judged.status, 'unknown', `the old shape takes a row with no attempt on record as proof: ${JSON.stringify(judged).slice(0, 300)}`);
  assert.ok(flat(judged.status_reason).includes(UNSEALED_NO_ATTEMPT), judged.status_reason);
  assert.doesNotMatch(judged.status_reason, /Nothing was written/);
  assert.equal((await x.db.query('SELECT plan FROM customers WHERE id = 7')).rows[0].plan, 'free', 'nothing written');
  assert.ok(!('markerSealed' in JSON.parse(readFileSync(join(x.dir, 'config.json'), 'utf8'))), "0.3.0's configuration is not marked sealed by serve");
  await stopServe();
  // Addendum 4, E8 (P2A-10), checked last so that the rest of this case runs on a build without it: the
  // Database page says when it last checked, with the time.
  assert.match(databaseText, /when last checked[^.]{0,60}\d{1,2}:\d{2}/i, 'the Database page does not say when it last checked');
});

// Fails when: serving 0.3.0's install with the build, without init --replace, leaves something 0.3.0 cannot read (Addendum 1, A1: such an installation can still go back).
test('PG-PA1-01 (A1): an installation the build served without init --replace can still be served by 0.3.0', { skip: SKIP }, async () => {
  assert.ok(x, 'PG-P22-U1 made the install');
  await stopServe();
  x.proxy.retarget(x.cluster.port);
  const old = await serve(RELEASE_030, x);
  assert.match(old.server.output(), /Review page:/, '0.3.0 starts');
  // 0.3.0 reads every record the build wrote or saved (the build applied this one in PG-P22-U1).
  assert.ok(['applied', 'pending'].includes((await old.agent.call('status', { change_id: pending030 })).status), '0.3.0 reads the record');
  const id = await propose(old, 8, 'pro');
  assert.equal((await old.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await old.agent.call('status', { change_id: id })).status, 'applied', '0.3.0 applies a change');
  await stopServe();
});

test('PG-P22-U2 (P2-2): init --replace adds the seal column and changes nothing else in the table, its rows or chopmark.installation', { skip: SKIP }, async () => {
  assert.ok(x, 'PG-P22-U1 made the install');
  // Whatever PG-P22-U1 left running stops first: init --replace refuses beside a running serve.
  await stopServe();
  x.proxy.retarget(x.cluster.port);
  const before = await applied(x);
  const replaced = await as(BUILD, () => runInit(x, ['--replace']));
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  assert.ok(replaced.stdout.includes(`  ${ADD_COLUMN};`), `init --replace prints the statement that adds the column:\n${replaced.stdout}`);
  const after = await applied(x);
  assert.equal(after.shape.columns, `${before.shape.columns}, mac text false -`, 'the column is added last, nullable, with no default, and no other column changes');
  assert.deepEqual({ ...after.shape, columns: '' }, { ...before.shape, columns: '' }, 'constraints, indexes, grants, owner and persistence are as they were');
  assert.deepEqual(after.rows, before.rows, 'every row is kept as it was');
  assert.deepEqual(after.installation, before.installation, 'chopmark.installation is as it was');
  assert.equal((await x.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE mac IS NOT NULL')).rows[0].n, '0', 'no row is given a seal it did not have');
  // Addendum 1, A3: from now on the configuration says the installation is sealed.
  assert.equal(JSON.parse(readFileSync(join(x.dir, 'config.json'), 'utf8')).markerSealed, true, 'the configuration records that the installation is sealed');
});

test('PG-P22-U3 (P2-2): after init --replace, serve says nothing about the seal, and a new change is sealed', { skip: SKIP }, async () => {
  assert.ok(x, 'PG-P22-U1 made the install');
  const r = await serve(BUILD, x);
  assert.ok(!flat(r.server.output()).includes("no column for Chopmark's seal"), r.server.output());
  const database = await r.browser.get(r.browser.path('/database'));
  assert.ok(!pageText(database.text).includes("no column for Chopmark's seal"));
  const id = await propose(r, 5, 'pro');
  const digest: string = (await r.browser.changeJson(id)).digest;
  assert.equal((await r.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await r.agent.call('status', { change_id: id })).status, 'applied');
  const secret = JSON.parse(readFileSync(join(x.dir, 'config.json'), 'utf8')).lockSecret;
  const mac = (await x.db.query('SELECT mac FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].mac;
  assert.equal(mac, createHmac('sha256', secret).update(`chopmark marker\n${id}\n${digest}`).digest('hex'));
  assert.equal(record(x, id).attempt.markerSealed, true);
  // The changes settled or applied under the released rule stay as they were.
  assert.equal((await r.agent.call('status', { change_id: lost030 })).status, 'applied');
  assert.equal((await r.agent.call('status', { change_id: pending030 })).status, 'applied');
  await stopServe();
});

// Fails when: after init --replace under the build, release 0.3.0 still starts on the database (the column was not added), or refuses with other words than measured (Addendum 1, A1: the earlier version's refusal is the expected result).
test('PG-PA1-02 (A1): after init --replace under the build, release 0.3.0 refuses the database', { skip: SKIP }, async () => {
  assert.ok(x, 'PG-P22-U1 made the install');
  await stopServe();
  x.proxy.retarget(x.cluster.port);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) env[k] = v;
  // Not spawnSync: the proxy runs in this process, and must go on forwarding while 0.3.0 connects.
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(RELEASE_030, ['serve', '--dir', x.dir, '--port', String(x.port)], { cwd: x.project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
  if (r.status === null) assert.fail(`0.3.0 started on the database the build sealed (stopped by the test): ${r.stdout}`);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, REFUSAL_030);
  assert.equal(await hasSealColumn(x), true, 'the column is still there: going back by dropping it is not the way');
});

// ---- install Y: a 0.3.0 change still unknown when init --replace adds the column -------------------------

test('PG-P22-U4 (P2-2): a 0.3.0 change whose reply was lost, unknown when init --replace adds the column, is settled by the released rule', { skip: SKIP }, async () => {
  const y = await install(RELEASE_030);
  const old = await serve(RELEASE_030, y);
  const lost = await propose(old, 6, 'team');
  await loseTheReply(y, old, lost);
  await stopServe();
  y.proxy.retarget(y.cluster.port);
  const replaced = await as(BUILD, () => runInit(y, ['--replace']));
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  assert.equal(await hasSealColumn(y), true);
  assert.equal(record(y, lost).status, 'unknown', 'init --replace keeps the record as it was');
  assert.ok(!('markerSealed' in (record(y, lost).attempt ?? {})), "0.3.0's attempt does not say it was sealed");
  const r = await serve(BUILD, y);
  const st = await settled(r, lost);
  assert.equal(st.status, 'applied', `the attempt on record was made without sealing, so its row's digest decides: ${JSON.stringify(st)}`);
  assert.equal(st.status_reason, APPLIED_BY_RECOVERY);
  assert.equal((await y.db.query('SELECT mac FROM chopmark.applied WHERE change_id = $1', [lost])).rows[0].mac, null, 'its row keeps no seal');
  await stopServe();
});

// ---- install Z: a change 0.3.0 proposed, still pending when init --replace adds the column ----------------

// Fails when: a change proposed under 0.3.0 and still pending across the upgrade and init --replace cannot be approved under the build, or applies without the seal the installation makes now.
test('PG-P22-U5 (P2-2): a change 0.3.0 proposed, still pending when init --replace adds the column, is approved under the build and applies with a sealed marker row', { skip: SKIP }, async () => {
  const z = await install(RELEASE_030);
  const old = await serve(RELEASE_030, z);
  const pending = await propose(old, 9, 'team');
  await stopServe();
  const proposed = record(z, pending);
  assert.equal(proposed.status, 'pending');
  const replaced = await as(BUILD, () => runInit(z, ['--replace']));
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  assert.equal(await hasSealColumn(z), true);
  assert.deepEqual(record(z, pending), proposed, 'init --replace keeps the record as it was');
  const r = await serve(BUILD, z);
  assert.equal((await r.browser.decide(pending, 'approve', PASSPHRASE)).status, 303);
  const st = await r.agent.call('status', { change_id: pending });
  assert.equal(st.status, 'applied', JSON.stringify(st).slice(0, 400));
  assert.equal((await z.db.query('SELECT plan FROM customers WHERE id = 9')).rows[0].plan, 'team', 'the change was written');
  // The attempt is made now, on the sealed table: sealed, like a change proposed under the build (PG-P22-U3).
  assert.equal(record(z, pending).attempt.markerSealed, true, 'the attempt says it was sealed');
  const row = (await z.db.query('SELECT digest, mac FROM chopmark.applied WHERE change_id = $1', [pending])).rows[0];
  assert.equal(row.digest, proposed.digest, 'the marker row holds the digest 0.3.0 gave the change');
  const secret = JSON.parse(readFileSync(join(z.dir, 'config.json'), 'utf8')).lockSecret;
  assert.equal(row.mac, createHmac('sha256', secret).update(`chopmark marker\n${pending}\n${row.digest}`).digest('hex'), 'the marker row carries the seal');
  await stopServe();
});
