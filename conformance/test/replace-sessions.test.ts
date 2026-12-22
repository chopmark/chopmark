// Ruling P2-3 (P2-rulings-postgres-0.4.0.md): `init --replace` on Postgres ends the two roles' open
// sessions. After the passwords are changed and before init reports success, init ends every other
// session of the two roles (pg_terminate_backend) and checks that none is left. If the account
// running init may not end them, or one is still there, init says so in plain words: how many
// sessions of which role are still open, the statement that ends them, and who can run it; and it
// does not say the old passwords no longer give access. With no such session, init's output is as
// before, with no added line. Written by the test author before the build; the statement and the
// words: engines/T12/RULINGS-T12.md, section 3.
//
// Measured on Postgres 16 (engines/T12/ev/p22-facts-fix8.jsonl): the suite's operator (app_owner,
// CREATEROLE, not a superuser) holds the roles it made WITH ADMIN, INHERIT FALSE, SET FALSE, and may
// not end their sessions (42501, "permission denied to terminate process"); granted
// pg_signal_backend, it may.
//
//   PG-P23-01  an operator that may end them (granted pg_signal_backend): a reader session and a writer
//              session opened with the old passwords are gone after init --replace, none is left, and
//              init says how many it ended; it ends them with the one-argument pg_terminate_backend
//              (Addendum 3, C1: Postgres 13 has no timeout argument)
//   PG-P23-02  no such session: init --replace's output has no added line, and its one new statement is
//              the count
//   PG-P23-03  an operator that may not end them: init says how many sessions of which role are still
//              open, the statement that ends them and who can run it, does not say the old passwords no
//              longer give access, and the sessions are indeed still open
//
// Assumptions: ASSUMPTIONS.md, "Fourteenth round".

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { runCli, waitFor } from './helpers/chopmark.ts';
import { APP_OWNER, createAppDatabase, freePort, startCluster, textTypes, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text NOT NULL);
INSERT INTO customers VALUES (1, 'free');
`;
/** The statement init gives for ending the sessions itself (RULINGS-T12.md, section 3). */
const TERMINATE = "SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename IN ('chopmark_reader', 'chopmark_writer');";
/** init's count of the roles' other sessions, as the server logs it (RULINGS-T12.md, section 3). */
const COUNT =
  'SELECT a.usename::pg_catalog.text, pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_stat_activity a WHERE a.usename IN ($1, $2) AND a.pid <> pg_catalog.pg_backend_pid() GROUP BY 1 ORDER BY 1';

let cluster: Cluster;
let appUrl: string;
let project: string;
let dir: string;
let port: number;
const open: pg.Client[] = [];

before(async () => {
  cluster = await startCluster({ logStatements: true });
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
  dir = join(project, '.chopmark');
  port = await freePort();
  const first = await init([]);
  assert.equal(first.code, 0, first.stdout + first.stderr);
});

after(async () => {
  for (const c of open) await c.end().catch(() => {});
  cluster?.stop();
});

function init(extra: string[]) {
  return runCli(['init', '--dir', dir, '--tables', 'public.customers', '--port', String(port), '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply', ...extra], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

const config = () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));

/** A session of a role, opened with the password the configuration holds now (soon the old one). */
async function session(role: 'reader' | 'writer'): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: config()[`${role}Url`], types: textTypes });
  client.on('error', () => {});
  await client.connect();
  await client.query('SELECT 1');
  open.push(client);
  return client;
}

const alive = (c: pg.Client) => c.query('SELECT 1').then(() => true, () => false);

async function sessionsOfTheRoles(): Promise<Record<string, string>> {
  const su = await cluster.connect('app');
  try {
    const rows = (await su.query("SELECT usename::text AS u, count(*)::text AS n FROM pg_stat_activity WHERE usename IN ('chopmark_reader', 'chopmark_writer') GROUP BY 1 ORDER BY 1")).rows;
    return Object.fromEntries(rows.map((r: { u: string; n: string }) => [r.u, r.n]));
  } finally {
    await su.end();
  }
}

async function asSuperuser(sql: string): Promise<void> {
  const su = await cluster.connect('app');
  try {
    await su.query(sql);
  } finally {
    await su.end();
  }
}

/** init's lines with a check mark. */
const checks = (out: string) => out.split('\n').filter((l) => l.startsWith('✓ '));
const flat = (out: string) => out.replace(/\s+/g, ' ');

// Fails when: init --replace leaves a session opened with an old password alive (0.4.0 before this round, as 0.3.0: it does nothing about them).
test('PG-P23-01 (P2-3): with an operator that may end them, the roles\' sessions opened with the old passwords are gone after init --replace, and none is left', async () => {
  await asSuperuser(`GRANT pg_signal_backend TO ${APP_OWNER}`);
  try {
    const reader = await session('reader');
    const writer = await session('writer');
    const replaced = await init(['--replace']);
    assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
    assert.equal(await alive(writer), false, 'the writer session opened with the old password still answers');
    assert.equal(await alive(reader), false, 'the reader session opened with the old password still answers');
    assert.deepEqual(await sessionsOfTheRoles(), {}, 'a session of the roles is left');
    assert.ok(checks(replaced.stdout).includes('✓ Ended 2 sessions the roles still had open with their old passwords.'), `init says what it ended:\n${replaced.stdout}`);
    // Addendum 3, C1: Postgres 13 has no pg_terminate_backend(pid, timeout); init uses the
    // one-argument form, then waits by reading pg_stat_activity.
    const log = readFileSync(cluster.logFile, 'utf8');
    const calls = log.split('\n').filter((l) => /pg_terminate_backend\s*\(/.test(l) && /LOG: {2}(statement|execute)/.test(l));
    assert.ok(calls.length > 0, 'init ended the sessions with pg_terminate_backend');
    for (const call of calls) assert.doesNotMatch(call, /pg_terminate_backend\s*\([^()]*,/, `the two-argument form, which Postgres 13 does not have: ${call}`);
    assert.doesNotMatch(flat(replaced.stdout), /may not end them|still open/, replaced.stdout);
  } finally {
    await asSuperuser(`REVOKE pg_signal_backend FROM ${APP_OWNER}`);
  }
});

// Fails when: init --replace adds a line where there was no session to end, or sends more than the count.
test('PG-P23-02 (P2-3): with no session of the roles open, init --replace\'s output has no added line, and its one new statement is the count', async () => {
  // Whatever an earlier case left open is ended first, by the cluster's superuser.
  for (const c of open.splice(0)) await c.end().catch(() => {});
  // The one-argument form, which every supported version has (Postgres 13 has no timeout
  // argument), and then a wait until the sessions are gone.
  await asSuperuser("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename IN ('chopmark_reader', 'chopmark_writer')");
  await waitFor('the roles\' sessions to end', async () => Object.keys(await sessionsOfTheRoles()).length === 0, 5_000);
  assert.deepEqual(await sessionsOfTheRoles(), {});
  const mark = statSync(cluster.logFile).size;
  const replaced = await init(['--replace']);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  assert.deepEqual(checks(replaced.stdout), ['✓ Roles, grants and the schema "chopmark" are in place.', '✓ Both roles can log in.'], 'the check marks are the ones release 0.3.0 printed');
  assert.doesNotMatch(replaced.stdout, /session/i, 'no line about sessions');
  assert.doesNotMatch(replaced.stdout, /^! /m, 'no warning');
  const log = readFileSync(cluster.logFile).subarray(mark).toString('utf8');
  assert.equal(log.split(COUNT).length - 1, 1, `init counts the roles' other sessions once, with the ruled statement:\n${log.split('\n').filter((l) => /pg_stat_activity/.test(l)).join('\n')}`);
  // PostgreSQL 16 writes "parameters:" in the detail line, 17 and later "Parameters:" (Addendum 10, J2).
  assert.match(log, /DETAIL: {2}[Pp]arameters: \$1 = 'chopmark_reader', \$2 = 'chopmark_writer'/, 'the count names the two roles, as parameters');
  assert.doesNotMatch(log, /pg_terminate_backend/, 'nothing is ended when nothing is open');
  // Addendum 4, E8 (P2A-11): init never counts its own login checks as sessions left open; three more runs.
  for (let i = 0; i < 3; i++) {
    const again = await init(['--replace']);
    assert.equal(again.code, 0, again.stdout + again.stderr);
    assert.doesNotMatch(again.stdout + again.stderr, /session/i, `run ${i + 2}: init reported a session: ${again.stdout}`);
  }
});

// Fails when: init, unable to end the sessions, says nothing (0.4.0 before this round), says they were ended, or says the old passwords no longer give access.
test('PG-P23-03 (P2-3): with an operator that may not end them, init says how many sessions of which role are still open, the statement and who can run it, and does not claim the old passwords no longer give access', async () => {
  const reader = await session('reader');
  const writerOne = await session('writer');
  const writerTwo = await session('writer');
  const replaced = await init(['--replace']);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  const said = flat(replaced.stdout + replaced.stderr);
  for (const part of ['3 sessions', 'chopmark_reader: 1', 'chopmark_writer: 2', `${APP_OWNER} may not end them`, 'superuser', 'pg_signal_backend', TERMINATE]) {
    assert.ok(said.includes(part), `init does not say ${JSON.stringify(part)}:\n${replaced.stdout}${replaced.stderr}`);
  }
  assert.doesNotMatch(said, /no longer/i, 'init must not say the old passwords no longer give access while such a session is open');
  assert.ok(!checks(replaced.stdout).some((l) => /session/i.test(l)), `a check mark about sessions:\n${replaced.stdout}`);
  // What init said is true: the sessions are still open.
  for (const [what, c] of [['reader', reader], ['first writer', writerOne], ['second writer', writerTwo]] as const) {
    assert.equal(await alive(c), true, `the ${what} session was ended after all`);
  }
  assert.deepEqual(await sessionsOfTheRoles(), { chopmark_reader: '1', chopmark_writer: '2' });
  await asSuperuser("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename IN ('chopmark_reader', 'chopmark_writer')");
});
