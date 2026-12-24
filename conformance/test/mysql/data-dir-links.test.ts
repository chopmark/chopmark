// DD-L6-19 to DD-L6-21: the MySQL init takes the data directory's lock as the Postgres one does
// (../data-dir-links.test.ts), so it must refuse a serve.lock that is a link in the same way,
// before it writes anything and before a login is sent. No real server is needed.
//
// Listed in TESTCASES.md, "The third audit's leads 4 and 6".

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeCertificates } from '../helpers/certs.ts';
import { runCli, type CliResult } from '../helpers/chopmark.ts';
import { A_LINK, canary, refusedEntry, tree, type Canary } from '../helpers/links.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { scratchDir } from './helpers/mysql-server.ts';
import { freePort, PASSPHRASE } from './helpers/scenario.ts';

let work: string;

before(() => {
  work = scratchDir();
});

after(() => rmSync(work, { recursive: true, force: true }));

/** A project whose .chopmark holds only a link named serve.lock, to a dummy file beside the project. */
function planted(name: string): { project: string; outside: Canary } {
  const root = join(work, name);
  const project = join(root, 'project');
  mkdirSync(join(project, '.chopmark'), { recursive: true });
  const outside = canary(join(root, 'canary.txt'));
  symlinkSync('../../canary.txt', join(project, '.chopmark', 'serve.lock'));
  return { project, outside };
}

function init(project: string, url: string): Promise<CliResult> {
  return runCli(['init', '--tables', 'app.t', '--apply'], { cwd: project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE }, timeoutMs: 30_000 });
}

const socketUrl = (path: string) => `mysql://app_owner:dummy-password@localhost/app?socket=${encodeURIComponent(path)}&socket-peer-uid=${process.getuid!()}`;

async function refuses(name: string, url: string): Promise<void> {
  const { project, outside } = planted(name);
  const was = tree(project);
  const result = await init(project, url);
  outside.unchanged(name);
  refusedEntry(result, 'serve.lock', A_LINK, name);
  assert.deepEqual(tree(project), was);
}

test('DD-L6-19: MySQL init refuses a serve.lock that is a link, leaves its target alone, and sends no login', async () => {
  const socketPath = join(work, 'fake.sock');
  const fake = new FakeMysql('full-auth', { socketPath });
  await fake.start();
  try {
    await refuses('socket', socketUrl(socketPath));
    assert.deepEqual(fake.afterConnect(), [], `init sent something: ${fake.events.join(' | ')}`);
  } finally {
    await fake.stop();
  }
});

test('DD-L6-20: the same over TLS to a port where nothing listens', async () => {
  const certs = join(work, 'certs');
  mkdirSync(certs);
  const { ca } = makeCertificates(certs);
  await refuses('tls', `mysql://app_owner:dummy-password@127.0.0.1:${await freePort()}/app?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(ca)}`);
});

test('DD-L6-21: the same for a socket that does not exist, with no socket-peer-uid: the link is what init names', async () => {
  await refuses('dead', `mysql://app_owner:dummy-password@localhost/app?socket=${encodeURIComponent(join(work, 'none.sock'))}`);
});
