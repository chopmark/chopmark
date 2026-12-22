// MY-P13-01 to MY-P13-03: ruling P1-3 of the 0.4.0 hardening round (P1-rulings-postgres-0.4.0.md)
// on MySQL. init's closing text ends with the same paragraph as on Postgres (../init-closing.test.ts):
// an agent running as the same operating-system user as Chopmark can read the database passwords
// in its configuration file and use them; running Chopmark as a separate user stops that, and the
// guide has the steps and their limits (Addendum 2, B1), with a link to it. The exact lines are in
// ../helpers/separate-user.ts, shared with the Postgres file, so the two engines cannot differ.
//
// MY-P13-01: a first init that writes the client file. MY-P13-02: init --replace. MY-P13-03: init
// without --client (the Agent section is printed) into a data directory that is not .chopmark.
//
// Bugs these catch: no paragraph on MySQL; other words than on Postgres ("accounts" for "roles",
// a path); the paragraph inside "What Chopmark checks, and what it cannot see" instead of last.
//
// Assumptions: A-R13-1 (ASSUMPTIONS.md, thirteenth round).

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { assertClosingParagraph } from '../helpers/separate-user.ts';
import { startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { createAppDatabase, freePort, ownerUrl, runInit } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'free');
`;

let my: MysqlServer;
let project: string;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA);
  project = join(my.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await my?.stop();
});

test('MY-P13-01 and -02: init and init --replace on MySQL end with the paragraph on where the passwords are kept', async () => {
  const dir = join(project, '.chopmark');
  const port = await freePort();
  const first = await runInit(project, { dir, tables: ['app.customers'], port, url: ownerUrl(my), args: ['--role-prefix', 'closing'], clientConfig: '.mcp.json' });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assertClosingParagraph(first, 'init on MySQL');
  // Next comes right before it, whole; the limits section stays where it was.
  assert.match(first.stdout, /\n {2}3\. Open the review page that serve prints, and approve or reject the change\n {5}with your passphrase\.\n\n {2}An agent running as/);
  assert.ok(first.stdout.indexOf('What Chopmark checks, and what it cannot see') < first.stdout.indexOf('\nNext\n'), 'the limits section comes before Next');
  const again = await runInit(project, { dir, tables: ['app.customers'], port, url: ownerUrl(my), args: ['--role-prefix', 'closing', '--replace'], clientConfig: '.mcp.json' });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assertClosingParagraph(again, 'init --replace on MySQL');
});

test('MY-P13-03: without --client and with another data directory, the paragraph is the same and names no path', async () => {
  const result = await runInit(project, { dir: join(project, 'elsewhere', 'chopmark-data'), tables: ['app.customers'], port: await freePort(), url: ownerUrl(my), args: ['--role-prefix', 'closingtwo'], clientConfig: null });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\nAgent\n {2}Shown once\./, 'the Agent section is printed');
  assertClosingParagraph(result, 'init on MySQL without --client');
});
