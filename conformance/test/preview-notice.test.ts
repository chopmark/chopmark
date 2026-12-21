// Ruling R8 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md): MySQL ships
// inside the 0.4.0 download as an opt-in preview. So the binary this suite tests in a release is one
// with MySQL support, and a build from source without the cargo feature serves Postgres alone. The
// Postgres half of R8, on either kind of build (helpers/build.ts says how the kind is learned):
//
//   PG-R8-01  the last line of `chopmark help` names what the build supports, and agrees with what
//             the build does: "Databases this build supports: PostgreSQL, MySQL (preview)." on a
//             build with MySQL support, "Databases this build supports: PostgreSQL." on one without
//   PG-R8-02  init on Postgres never says MySQL's preview notice (the two sentences of
//             helpers/build.ts, or the address of MySQL's limits), with --apply or asked for apply,
//             on either kind of build
//
// The MySQL half (init on MySQL says the notice; the build without MySQL's line) is in
// mysql/preview-notice.test.ts. Rust pins of the docs, the listing files and CI: src/r8_docs_tests.rs.
//
// Bugs these catch: a help line that still says PostgreSQL alone in the download, or says MySQL
// without "(preview)"; a help line that does not match the build; the preview notice printed for
// every engine, or for Postgres when the build has MySQL support.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { MYSQL_PREVIEW, SUPPORTED_POSTGRES_ONLY, SUPPORTED_WITH_MYSQL, buildHasMysql, joined, supportedLine } from './helpers/build.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text);
INSERT INTO customers VALUES (1, 'free');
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

test('PG-R8-01 (R8): the last line of help names the databases the build supports, MySQL as a preview, and agrees with what the build does with a mysql:// string', async () => {
  const kind = await buildHasMysql(undefined, project);
  const { line, last, help } = await supportedLine(undefined, project);
  assert.equal(help.code, 0, help.stdout + help.stderr);
  const want = kind.mysql ? SUPPORTED_WITH_MYSQL : SUPPORTED_POSTGRES_ONLY;
  assert.equal(last, want, `a build ${kind.mysql ? 'with' : 'without'} MySQL support (its init said to a mysql:// string: ${JSON.stringify(joined(kind.probe.stderr).slice(0, 300))}); help ends: ${JSON.stringify(help.stdout.slice(-300))}`);
  assert.equal(line, want, 'the line stands once, as the last line');
  assert.equal(joined(help.stdout).split('Databases this build supports:').length - 1, 1, 'the line stands once');
});

test('PG-R8-02 (R8): init on Postgres says nothing of MySQL\'s preview, with --apply and when it asks for apply, on either kind of build', async () => {
  const kind = await buildHasMysql(undefined, project);
  const problems: string[] = [];
  const env = { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE };
  const asked = await runCli(['init', '--dir', join(project, 'asked'), '--role-prefix', 'previewasked', '--tables', 'public.customers', '--port', String(await freePort())], { cwd: project, env, input: 'no\n' });
  if (asked.code === 0) problems.push(`init asked for apply and was told no, yet ended 0: ${asked.stdout}`);
  if (!/Type apply/.test(asked.stdout)) problems.push(`the state: init did not ask for apply: ${JSON.stringify(asked.stdout.slice(-400))}`);
  const applied = await runCli(['init', '--dir', join(project, 'applied'), '--role-prefix', 'previewapplied', '--tables', 'public.customers', '--port', String(await freePort()), '--apply'], { cwd: project, env });
  if (applied.code !== 0) problems.push(`the state: init --apply failed: ${applied.stdout}${applied.stderr}`);
  for (const [what, result] of [['asked for apply', asked], ['with --apply', applied]] as const) {
    const all = joined(result.stdout + '\n' + result.stderr);
    for (const sentence of MYSQL_PREVIEW) if (all.includes(sentence)) problems.push(`${what}: init on Postgres says ${JSON.stringify(sentence)} (a build ${kind.mysql ? 'with' : 'without'} MySQL support)`);
    if (/chopmark\.dev\/docs\/mysql/.test(all)) problems.push(`${what}: init on Postgres names the address of MySQL's limits`);
    if (/MySQL support/.test(all)) problems.push(`${what}: init on Postgres speaks of MySQL support: ${JSON.stringify(all.slice(all.indexOf('MySQL support') - 120, all.indexOf('MySQL support') + 120))}`);
  }
  assert.deepEqual(problems, []);
});
