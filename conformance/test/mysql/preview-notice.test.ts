// Ruling R8 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md): MySQL ships
// inside the 0.4.0 download as an opt-in preview, and the first time a setup uses MySQL, init says
// that MySQL support is a preview and where its limits are written. The exact words are in
// ../helpers/build.ts (MYSQL_PREVIEW): two sentences, in this order, in one paragraph.
//
//   MY-R8-01  init on MySQL, not given --apply: the two sentences stand once, together, on standard
//             output, before the SQL and before init asks for apply; told "no", nothing is created
//   MY-R8-02  init on MySQL with --apply (a first setup): the two sentences stand once, together,
//             before the SQL; not on standard error
//   MY-R8-03  the build under test (one with MySQL support) ends its help with "Databases this
//             build supports: PostgreSQL, MySQL (preview)."
//   MY-R8-04  the build without MySQL support (CHOPMARK_TEST_POSTGRES_ONLY_COMMAND, as for
//             MY-INIT-06) ends its help with "Databases this build supports: PostgreSQL."; skipped,
//             as MY-INIT-06 is, when that variable is not set
//
// The Postgres half (init on Postgres never says it; the help line on either kind of build) is in
// ../preview-notice.test.ts.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from '../helpers/chopmark.ts';
import { MYSQL_PREVIEW, MYSQL_PREVIEW_TEXT, SUPPORTED_POSTGRES_ONLY, SUPPORTED_WITH_MYSQL, buildHasMysql, joined, supportedLine } from '../helpers/build.ts';
import { startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { PASSPHRASE, createAppDatabase, freePort, ownerUrl, runInit } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'free');
`;
const POSTGRES_ONLY = process.env.CHOPMARK_TEST_POSTGRES_ONLY_COMMAND?.trim();

let mysql: MysqlServer;
let project: string;

before(async () => {
  mysql = await startMysql();
  await createAppDatabase(mysql, SCHEMA);
  project = join(mysql.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await mysql?.stop();
});

/** Problems with where the preview notice stands in init's standard output: once, whole, before the SQL (and before `before`, when given). */
function noticeProblems(stdout: string, what: string, before?: RegExp): string[] {
  const text = joined(stdout);
  const problems: string[] = [];
  const at = text.indexOf(MYSQL_PREVIEW_TEXT);
  const times = text.split(MYSQL_PREVIEW_TEXT).length - 1;
  if (at < 0) {
    const missing = MYSQL_PREVIEW.filter((s) => !text.includes(s));
    problems.push(
      missing.length > 0
        ? `${what}: init does not say ${missing.map((s) => JSON.stringify(s)).join(' and ')}: ${JSON.stringify(text.slice(0, 900))}`
        : `${what}: init says both sentences, but not together in this order as one paragraph: ${JSON.stringify(text.slice(0, 900))}`,
    );
    return problems;
  }
  if (times !== 1) problems.push(`${what}: init says the notice ${times} times`);
  // The heading SQL stands alone on its line, after a blank line (its next line joins it here).
  const sql = text.search(/\nSQL\s/);
  if (sql >= 0 && at > sql) problems.push(`${what}: the notice comes after the SQL`);
  if (before) {
    const asked = text.search(before);
    if (asked < 0) problems.push(`${what}: the state: init did not ask for apply`);
    else if (at > asked) problems.push(`${what}: the notice comes after init asks for apply`);
  }
  return problems;
}

test('MY-R8-01 (R8): init on MySQL, not given --apply, says once that MySQL support is a preview and where its limits are written, before the SQL and before it asks for apply; told no, it creates nothing', async () => {
  const dir = join(project, 'asked');
  const result = await runCli(['init', '--dir', dir, '--tables', 'app.customers', '--role-prefix', 'previewasked', '--approver', 'test reviewer', '--port', String(await freePort())], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: ownerUrl(mysql), CHOPMARK_PASSPHRASE: PASSPHRASE },
    input: 'no\n',
  });
  const problems = noticeProblems(result.stdout, 'asked for apply', /Type apply to run/);
  for (const sentence of MYSQL_PREVIEW) if (joined(result.stderr).includes(sentence)) problems.push(`asked for apply: standard error says ${JSON.stringify(sentence)}`);
  if (result.code === 0) problems.push('init was told no and ended 0');
  const root = await mysql.root();
  try {
    const made = await root.rows("SELECT user FROM mysql.user WHERE user LIKE 'previewasked\\_%'");
    if (made.length > 0) problems.push(`init told no made accounts: ${JSON.stringify(made)}`);
  } finally {
    await root.end();
  }
  assert.deepEqual(problems, []);
});

test('MY-R8-02 (R8): init on MySQL with --apply, a first setup, says the notice once, before the SQL, on standard output only', async () => {
  const init = await runInit(project, { dir: join(project, 'applied'), tables: ['app.customers'], port: await freePort(), url: ownerUrl(mysql), args: ['--role-prefix', 'previewapplied'], clientConfig: null });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const problems = noticeProblems(init.stdout, 'with --apply');
  for (const sentence of MYSQL_PREVIEW) if (joined(init.stderr).includes(sentence)) problems.push(`with --apply: standard error says ${JSON.stringify(sentence)}`);
  assert.deepEqual(problems, []);
});

test('MY-R8-03 (R8): the build under test, one with MySQL support, ends its help with "Databases this build supports: PostgreSQL, MySQL (preview)."', async () => {
  const kind = await buildHasMysql(undefined, project);
  assert.equal(kind.mysql, true, `the state: the MySQL suite tests a build with MySQL support: ${joined(kind.probe.stderr).slice(0, 300)}`);
  const { line, last, help } = await supportedLine(undefined, project);
  assert.equal(help.code, 0, help.stdout + help.stderr);
  assert.equal(last, SUPPORTED_WITH_MYSQL, `help ends: ${JSON.stringify(help.stdout.slice(-300))}`);
  assert.equal(line, SUPPORTED_WITH_MYSQL);
});

test(
  'MY-R8-04 (R8): the build without MySQL support ends its help with "Databases this build supports: PostgreSQL."',
  { skip: POSTGRES_ONLY ? false : 'CHOPMARK_TEST_POSTGRES_ONLY_COMMAND is not set: it names a build without the mysql feature (as for MY-INIT-06)' },
  async () => {
    const command = POSTGRES_ONLY!.split(/\s+/);
    const kind = await buildHasMysql(command, project);
    assert.equal(kind.mysql, false, `the state: CHOPMARK_TEST_POSTGRES_ONLY_COMMAND names a build without MySQL support, yet its init did not refuse a mysql:// string by name: ${joined(kind.probe.stderr).slice(0, 300)}`);
    const { line, last, help } = await supportedLine(command, project);
    assert.equal(help.code, 0, help.stdout + help.stderr);
    assert.equal(last, SUPPORTED_POSTGRES_ONLY, `help ends: ${JSON.stringify(help.stdout.slice(-300))}`);
    assert.equal(line, SUPPORTED_POSTGRES_ONLY);
  },
);
