// What MySQL init says when a check fails after its SQL has run. MySQL commits each statement at
// once, so by then the accounts and their grants are there. The checks after the SQL used to end
// with the words of the checks before it, "Nothing was changed.", which was not true.
//
// Wanted: a failure after the SQL says that the accounts or grants were changed already and to run
// init again; a failure before it still says "Nothing was changed."
//
// MY-MSG-01 to MY-MSG-07 are listed in TESTCASES.md, "The third audit's leads 4 and 6, second
// round". The fault proxy cuts init's connection at a chosen statement.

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
  await createAppDatabase(my, 'CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;');
  root = await my.root();
  proxy = new MysqlProxy(join(my.dir, 'proxy.sock'), my.socket);
  await proxy.start();
});

after(async () => {
  await root?.end();
  await proxy?.stop();
  await my?.stop();
});

/** The last statement of init's SQL. */
const LAST = /^GRANT SELECT, TRIGGER ON `chopmark`\.`installation` TO/;

function start(prefix: string) {
  const project = join(my.dir, prefix);
  mkdirSync(project, { recursive: true });
  return async () => runInit(project, { tables: ['app.t'], port: await freePort(), url: ownerUrl(my, { socketPath: proxy.path }), args: ['--role-prefix', prefix], clientConfig: null });
}

/** The accounts of the case that exist now, by name. */
async function accounts(prefix: string): Promise<string[]> {
  const found = await root.rows(`SELECT user FROM mysql.user WHERE user IN ('${prefix}_reader', '${prefix}_writer') ORDER BY user`);
  return found.map((r) => String(Object.values(r)[0]));
}

for (const [id, what, at] of [
  ['MY-MSG-01', 'the check of the marker tables, the first read after the SQL', /./],
  ['MY-MSG-02', 'the search for other accounts of these names', /FROM mysql\.user/i],
  ['MY-MSG-03', 'the check of each account as made', /CAST\(User_attributes AS CHAR\)/],
  ['MY-MSG-04', 'the check of the roles the accounts hold', /DEFAULT_ROLE_USER/],
  ['MY-MSG-05', 'the reader\'s check of its own grants', /^SHOW GRANTS/i],
  ['MY-MSG-06', 'the search for sessions init did not open', /PROCESSLIST/i],
] as const) {
  test(`${id}: init's connection is lost at ${what}: init does not say that nothing was changed, but that the accounts are there and to run init again`, async () => {
    const prefix = id.toLowerCase().replaceAll('-', '');
    const run = start(prefix);
    // The last grant is held while the fault for a statement after it is armed.
    const paused = proxy.arm(LAST, 'pause');
    const running = run();
    const reached = await Promise.race([paused.then(() => true), running.then(() => false)]);
    if (!reached) {
      proxy.disarm();
      const r = await running;
      assert.fail(`init ended before its last grant: ${unwrapped(r.stdout + r.stderr)}`);
    }
    let cut = false;
    void proxy.arm(at, 'drop-before').then(() => (cut = true));
    proxy.release('forward');
    const result = await running;
    proxy.disarm();
    const said = unwrapped(result.stdout + result.stderr);
    assert.ok(cut, `init sent no statement matching ${at} after its SQL: ${said}`);
    assert.equal(result.code, 1, said);
    assert.deepEqual(await accounts(prefix), [`${prefix}_reader`, `${prefix}_writer`], 'the SQL had run');
    assert.equal(existsSync(join(my.dir, prefix, '.chopmark', 'config.json')), false);
    const error = unwrapped(result.stderr);
    assert.doesNotMatch(error, /nothing (was|has been) changed/i, error);
    assert.match(error, /\b(accounts|grants)\b[^.]*\b(already|exist|changed|made)\b/i, `init does not say what is there: ${error}`);
    assert.match(error, /run init again/i, `init does not say what to do: ${error}`);
  });
}

test('MY-MSG-07 (control): init\'s connection is lost at a read before its SQL: init says "Nothing was changed.", and nothing was', async () => {
  const prefix = 'mymsg07';
  void proxy.arm(/@@global\.mandatory_roles/, 'drop-before');
  const result = await start(prefix)();
  proxy.disarm();
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /Nothing was changed\./);
  assert.deepEqual(await accounts(prefix), []);
});
