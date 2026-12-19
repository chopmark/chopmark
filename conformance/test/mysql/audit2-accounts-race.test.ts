// Audit M4 (the re-audit), the accounts while init runs (section C, M4-2's gap variant). MySQL
// commits each of init's statements at once, so someone with CREATE USER can act between two of
// them. The fault proxy pauses init's connection at one statement while the test acts as root.
//
// The rule (coordinator's ruling): after creating, init verifies each account's attributes and
// that it is the only account matching that name; and that no session of those names is left
// that init did not open. Otherwise it refuses, and writes no configuration.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { MysqlProxy } from './helpers/proxy.ts';
import { createAppDatabase, freePort, ownerUrl, runInit, unwrapped } from './helpers/scenario.ts';

let my: MysqlServer;
let root: TextConnection;
let proxy: MysqlProxy;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, "CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB; INSERT INTO t VALUES (1, 'x');");
  root = await my.root();
  proxy = new MysqlProxy(join(my.dir, 'proxy.sock'), my.socket);
  await proxy.start();
});

after(async () => {
  await root?.end();
  await proxy?.stop();
  await my?.stop();
});

/** Runs init through the proxy, paused at the first statement matching `at`, and runs `meanwhile` there. */
async function initPaused(prefix: string, at: RegExp, meanwhile: () => Promise<void>) {
  const dir = join(my.dir, prefix);
  mkdirSync(dir, { recursive: true });
  const paused = proxy.arm(at, 'pause');
  const running = runInit(dir, { tables: ['app.t'], port: await freePort(), url: ownerUrl(my, { socketPath: proxy.path }), args: ['--role-prefix', prefix], clientConfig: null });
  // An init that ends without sending that statement (a build without MySQL, or another order)
  // fails here at once, instead of waiting for a pause that never comes until the file times out.
  const reached = await Promise.race([paused.then(() => true), running.then(() => false)]);
  if (!reached) {
    proxy.disarm();
    const r = await running;
    assert.fail(`init ended before it sent a statement matching ${at}, so the test could not act in the gap: ${unwrapped(r.stdout + r.stderr)}`);
  }
  try {
    await meanwhile();
  } finally {
    proxy.release('forward');
  }
  const r = await running;
  return { ...r, dir, said: unwrapped(r.stdout + r.stderr) };
}

test('section C: an account of the writer\'s name made at another host while init runs is seen after init\'s statements; init refuses and writes no configuration', async () => {
  const result = await initPaused('gapa', /^GRANT SELECT ON `app`\.`t`/, () => root.exec("CREATE USER 'gapa_writer'@'%' IDENTIFIED BY 'made-in-the-gap'").then(() => {}));
  try {
    assert.equal(result.code, 1, result.said);
    assert.match(result.said, /After init's statements ran/);
    assert.ok(result.said.includes('The account `gapa_writer`@`%` has the user name of one of Chopmark\'s accounts, at another host'), result.said);
    assert.equal(existsSync(join(result.dir, '.chopmark', 'config.json')), false);
  } finally {
    await root.exec("DROP USER IF EXISTS 'gapa_writer'@'%', 'gapa_writer'@'localhost', 'gapa_reader'@'localhost'");
  }
});

test('M4-2 (the gap): a session opened as the writer\'s name while init runs, its account dropped before init makes it, is found after init\'s statements and ended; init refuses', async () => {
  let gap: TextConnection | null = null;
  const result = await initPaused('gaps', /^CREATE USER 'gaps_writer'/, async () => {
    await root.exec("CREATE USER 'gaps_writer'@'localhost' IDENTIFIED BY 'made-in-the-gap'");
    gap = await my.connect({ user: 'gaps_writer', password: 'made-in-the-gap' });
    await root.exec("DROP USER 'gaps_writer'@'localhost'");
  });
  try {
    assert.equal(result.code, 1, result.said);
    assert.match(result.said, new RegExp(`a session that init did not open was connected as gaps_writer \\(id ${gap!.id}\\b`));
    assert.match(result.said, /init ended it/);
    await assert.rejects(gap!.rows('SELECT v FROM app.t'), 'the session opened in the gap reads app.t with init\'s grants');
    assert.deepEqual(await root.rows(`SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ${gap!.id}`), []);
    assert.equal(existsSync(join(result.dir, '.chopmark', 'config.json')), false);
  } finally {
    await (gap as TextConnection | null)?.end();
    await root.exec("DROP USER IF EXISTS 'gaps_writer'@'localhost', 'gaps_reader'@'localhost'");
  }
});
