// Twin of ../identity-review.test.ts on MySQL (engines plan 8.2 (a): "another schema"; plan
// 3.1 and 3.3). A proposal reviewed against one database must never be applied to another.
// On MySQL a copy of the application database can be another schema on the same server: it
// shares the server's @@server_uuid and, because the `chopmark` database is one per server,
// the same chopmark.installation id. Only the schema's name tells them apart. The record
// names its table with its schema (app.customers), so a change reviewed on `app` that an
// install for `copy` applied would write to `app`, a database that install was not set up for.
//
// The copy is made as another schema with the same table and rows; init --replace is pointed
// at it, with the same data directory.
//
// Bugs these catch: init --replace that leaves the old records in place; an identity that
// compares the server and the installation only (both are the same here); an apply that
// writes to the schema the record names without checking it is the one this install is for.
//
// Assumptions: A2, A7, A9, A-B6 (ASSUMPTIONS.md; A-B* in this group's fragment).

import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer } from '../helpers/chopmark.ts';
import { markers } from './helpers/inspect.ts';
import { ownerUrl, PASSPHRASE, readConfig, runInit, startMysqlScenario, tokenFrom, unwrapped, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'free');
`;

let s: MysqlScenario;
let oldChange: string;
let configBefore: any;
let replaced: { stdout: string; stderr: string; code: number | null };

async function plan(schema: string): Promise<string> {
  return (await s.db.value(`SELECT plan FROM \`${schema}\`.customers WHERE id = 1`))!;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.customers'] });
  const proposal = await s.agent.call('propose', { table: 'app.customers', reason: 'Customer 1 moves to pro.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] });
  oldChange = proposal.change_id;
  configBefore = readConfig(s.dataDir);
  await s.agent.close();
  await s.server.stop();
  // A copy of the database: another schema on the same server, with the same table and rows.
  await s.db.exec('CREATE DATABASE copy; CREATE TABLE copy.customers LIKE app.customers; INSERT INTO copy.customers SELECT * FROM app.customers');
  replaced = await runInit(s.projectDir, { tables: ['copy.customers'], port: s.port, url: ownerUrl(s.mysql, { database: 'copy' }), args: ['--replace'] });
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  s.token = tokenFrom(s.projectDir);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
});

after(async () => {
  await s?.stop();
});

test('identity review (MySQL): the copy is told apart by the schema name alone; the server uuid and the installation id are the same', () => {
  const config = readConfig(s.dataDir);
  assert.equal(configBefore.database.database, 'app');
  assert.equal(config.database.database, 'copy');
  assert.equal(config.database.systemIdentifier, configBefore.database.systemIdentifier);
  assert.equal(config.database.installationId, configBefore.database.installationId);
  assert.deepEqual(
    config.tables.map((t: { schema: string; name: string }) => [t.schema, t.name]),
    [['copy', 'customers']],
  );
});

test('finding 1: after init --replace onto a copy of the database, approving a proposal made on the original writes nothing to the copy', async () => {
  await s.browser.decide(oldChange, 'approve', PASSPHRASE);
  assert.equal(await plan('copy'), 'free', 'the copy was written with a change reviewed on another database');
  assert.equal(await plan('app'), 'free');
  assert.deepEqual(await markers(s.db, oldChange), []);
});

test('finding 1: init --replace onto another database moves the old records aside into a dated folder and says so', () => {
  assert.match(unwrapped(replaced.stdout), /\nEarlier records 1 change record was for database app, not copy\. It will not be shown or applied, and is kept in:/);
  assert.ok(!existsSync(join(s.dataDir, 'changes', `${oldChange}.json`)), 'the old record is no longer among the changes serve shows');
  const aside = readdirSync(s.dataDir).filter((name) => name.startsWith('moved-aside-'));
  assert.equal(aside.length, 1, `folders in ${s.dataDir}: ${readdirSync(s.dataDir).join(', ')}`);
  assert.match(aside[0]!, /^moved-aside-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/);
  assert.ok(existsSync(join(s.dataDir, aside[0]!, 'changes', `${oldChange}.json`)));
  // Named from the folder init ran in, on a line of its own.
  assert.ok(replaced.stdout.includes(`\n    ${join('.chopmark', aside[0]!)}\n`), `the folder is named in the output:\n${replaced.stdout}`);
});

test('finding 1: a record that names another database is refused at apply, with the difference, even if it is put back by hand; neither schema is written', async () => {
  const aside = readdirSync(s.dataDir).find((name) => name.startsWith('moved-aside-'));
  assert.ok(aside, 'no moved-aside folder');
  copyFileSync(join(s.dataDir, aside, 'changes', `${oldChange}.json`), join(s.dataDir, 'changes', `${oldChange}.json`));
  // A new serve reads the directory afresh.
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  assert.equal((await s.browser.decide(oldChange, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: oldChange });
  assert.equal(status.status, 'not applied', status.status_reason);
  assert.match(status.status_reason, /another database|different database/);
  assert.match(status.status_reason, /database name is copy, expected app/);
  assert.equal(await plan('copy'), 'free');
  assert.equal(await plan('app'), 'free', 'the schema the record names was not written either');
  assert.deepEqual(await markers(s.db, oldChange), []);
  const record = JSON.parse(readFileSync(join(s.dataDir, 'changes', `${oldChange}.json`), 'utf8'));
  assert.equal(record.status, 'not applied');
});
