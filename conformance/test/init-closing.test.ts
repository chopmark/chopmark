// Ruling P1-3 of the 0.4.0 hardening round (P1-rulings-postgres-0.4.0.md): init's closing text
// gains one short paragraph. It says that an agent running as the same operating-system user as
// Chopmark can read the database passwords in its configuration file and use them, and then the
// sentence of Addendum 2, B1: running Chopmark as a separate user stops that, and the guide has the
// steps and their limits, with a link to it. It is the last thing init prints, after a blank line,
// the same in every successful init and the same on MySQL (mysql/init-closing.test.ts); the exact
// lines are in helpers/separate-user.ts, and the proof tool's list holds them too (checked by
// tools/prove-refactor.test.ts).
//
// PG-P13-01: a first init that writes the client file. PG-P13-02: init --replace.
// PG-P13-03: init without --client (the Agent section is printed) into a data directory that is
// not .chopmark: the paragraph names no path. PG-P13-04: an init whose only table takes no
// change (Next has three steps): the passwords are kept all the same, so the paragraph is there.
//
// Bugs these catch: no paragraph; a paragraph on one engine only, or worded differently on each;
// one that names .chopmark/config.json where the configuration is elsewhere; one printed before
// Next, twice, or on standard error.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { assertClosingParagraph } from './helpers/separate-user.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text);
INSERT INTO customers VALUES (1, 'free');
CREATE TABLE loose (id integer, v text);
`;
const PASSPHRASE = 'a passphrase long enough';

let cluster: Cluster;
let appUrl: string;
let project: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', SCHEMA);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(() => {
  cluster?.stop();
});

function init(args: string[]) {
  return runCli(['init', ...args], { cwd: project, env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } });
}

test('PG-P13-01 and -02: init and init --replace end with the paragraph on where the passwords are kept', async () => {
  const dir = join(project, '.chopmark');
  const port = String(await freePort());
  const common = ['--dir', dir, '--role-prefix', 'closing', '--tables', 'public.customers', '--port', port, '--client', 'claude', '--client-config', join(project, '.mcp.json'), '--apply'];
  const first = await init(common);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assertClosingParagraph(first, 'init');
  // Next comes right before it, whole.
  assert.match(first.stdout, /\n {2}4\. Open the review page that serve prints, and approve or reject the change\n {5}with your passphrase\.\n\n {2}An agent running as/);
  const again = await init([...common, '--replace']);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assertClosingParagraph(again, 'init --replace');
});

test('PG-P13-03: without --client and with another data directory, the paragraph is the same and names no path', async () => {
  const result = await init(['--dir', join(project, 'elsewhere', 'chopmark-data'), '--role-prefix', 'closingtwo', '--tables', 'public.customers', '--port', String(await freePort()), '--apply']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /\nAgent\n {2}Shown once\./, 'the Agent section is printed');
  assertClosingParagraph(result, 'init without --client');
});

test('PG-P13-04: an init whose only table takes no change ends with the paragraph too', async () => {
  const result = await init(['--dir', join(project, 'read-only'), '--role-prefix', 'closingthree', '--tables', 'public.loose', '--port', String(await freePort()), '--apply']);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /It can only read: no table\s+here\s+takes a change\.\n\n {2}An agent running as/);
  assertClosingParagraph(result, 'init with a table that takes no change');
});
