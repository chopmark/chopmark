// H-*: the helper layer itself, with no Chopmark involved. These pass by design against any
// build: they prove that the rig the MySQL cases stand on works, so that a red case is red
// because of Chopmark, not because of the rig. The server starts as plan 8.5 says, the probe
// fixture loads and reads back exactly, the fault proxy holds and changes a COMMIT for a plain
// mysql2 client, a crash and a new server identity can be made, the fake server records what a
// client sends, and stopping leaves nothing behind.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeCertificates } from '../helpers/certs.ts';
import { assertBounded, FLAT_MARGIN, marginFor, type Cost } from './helpers/cost.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { checksum, dataLocks, generalLogOf, historyMark, metadataLocks, openTransactions, rowsAsText, snapshot, statementsSince } from './helpers/inspect.ts';
import { scratchDir, startMysql, textConnection, FIRST_PORT, LAST_PORT, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { PROBE_ROOT_FIRST, PROBE_SCHEMA } from './helpers/probe-fixture.ts';
import { MysqlProxy, packets, SERVER_STATUS_IN_TRANS, withStatus } from './helpers/proxy.ts';
import { createAppDatabase } from './helpers/scenario.ts';

let mysql: MysqlServer;
let root: TextConnection;
let work: string;

before(async () => {
  mysql = await startMysql();
  await createAppDatabase(mysql, PROBE_SCHEMA, { rootFirst: PROBE_ROOT_FIRST });
  root = await mysql.root('app');
  work = scratchDir();
});

after(async () => {
  await root?.end();
  await mysql?.stop();
  if (work) rmSync(work, { recursive: true, force: true });
});

test('H-01 the server runs as plan 8.5 says: by hand, its own directory, 127.0.0.1 and a socket, no X plugin, logs and history on', async () => {
  assert.ok(mysql.port >= FIRST_PORT && mysql.port <= LAST_PORT, `port ${mysql.port}`);
  const v = await root.objects(
    "SELECT VERSION() AS version, @@datadir AS datadir, @@port AS port, @@bind_address AS bind, @@socket AS socket, @@general_log AS general_log, @@log_output AS log_output, @@secure_file_priv AS files, (SELECT COUNT(*) FROM information_schema.PLUGINS WHERE PLUGIN_NAME = 'mysqlx' AND PLUGIN_STATUS = 'ACTIVE') AS mysqlx",
  );
  assert.equal(v[0]!.version, '26.10.0');
  // The server reports the data directory as given, and secure_file_priv with links resolved.
  assert.equal(v[0]!.datadir, mysql.dataDir + '/');
  assert.equal(v[0]!.port, String(mysql.port));
  assert.equal(v[0]!.bind, '127.0.0.1');
  assert.equal(v[0]!.socket, mysql.socket);
  assert.equal(v[0]!.general_log, '1');
  assert.equal(v[0]!.log_output, 'FILE,TABLE');
  assert.equal(v[0]!.files, realpathSync(mysql.filesDir) + '/');
  assert.equal(v[0]!.mysqlx, '0', 'the X plugin is not active');
  assert.equal(await root.value("SELECT ENABLED FROM performance_schema.setup_consumers WHERE NAME = 'events_statements_history_long'"), 'YES');
  assert.ok(existsSync(mysql.caPem), 'the server made its own certificate authority');
  assert.ok(mysql.dir.split('/').pop()!.startsWith('chopmark-test-'));
  // Started by hand, from the binary, with no option file read.
  const command = spawnSync('ps', ['-o', 'command=', '-p', String(mysql.pid())], { encoding: 'utf8' }).stdout.trim();
  assert.ok(command.startsWith('/opt/homebrew/bin/mysqld --no-defaults ') || command.startsWith(`${process.env.CHOPMARK_TEST_MYSQLD} --no-defaults `), command);
  assert.ok(command.includes(`--datadir=${mysql.dataDir}`), command);
});

test('H-02 the probe fixture loads, and the owner session reads every awkward value as exact text', async () => {
  assert.deepEqual(
    await root.rows("SELECT (SELECT COUNT(*) FROM customers), (SELECT COUNT(*) FROM invoices), (SELECT COUNT(*) FROM ledger_entries), (SELECT COUNT(*) FROM awkward)"),
    [['5', '50', '100', '4']],
  );
  assert.deepEqual(
    await root.rows("SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = 'app' ORDER BY ROUTINE_NAME"),
    [['f_side', 'FUNCTION'], ['p_side', 'PROCEDURE']],
  );
  const rows = await rowsAsText(root, 'app.awkward', 'id');
  assert.equal(rows.length, 4);
  const one = rows[0]!;
  assert.equal(one.big, '9007199254740993');
  assert.equal(one.ubig, '18446744073709551615');
  assert.equal(one.d38, '1234567890123456789012345678.0123456789');
  assert.equal(one.d65, '12345678901234567890123456789012345.123456789012345678901234567890');
  assert.equal(one.dtrail, '1.10');
  assert.equal(one.dt, '2026-12-18 10:00:00.123456');
  assert.equal(one.ts, '2026-12-18 10:00:00.123456');
  assert.equal(one.tm, '838:59:59.000000');
  assert.equal(one.bin, '\\x00ff80c328');
  assert.equal(one.blb, '\\xdeadbeef00');
  assert.equal(one.bt, '\\xa5');
  // MySQL's JSON keeps integers past 2^53 to the digit, and writes 1.10 as 1.1 (it normalises numbers).
  assert.equal(one.js, '{"big": 9007199254740993, "dec": 1.1, "neg": -9223372036854775808}');
  assert.equal(one.txt, '  padded  ');
  assert.equal(one.longtxt!.length, 99_999);
  assert.ok(one.longtxt!.endsWith('END-MARKER-7731'));
  assert.equal(one.st, 'x,y');
  const two = rows[1]!;
  assert.equal(two.big, '-9223372036854775808');
  assert.equal(two.tm, '-838:59:59.000000');
  assert.equal(two.bin, '\\x');
  assert.equal(two.txt, '');
  assert.equal(rows[2]!.txt, null);
  assert.equal(rows[3]!.txt, 'Zoë 東京 مرحبا 🚀');
  assert.equal(rows[3]!.bin, '\\x80');
  assert.equal(rows[3]!.js, '"Zoë 東京"');
  // The checksums and the snapshot read the same state twice alike.
  assert.equal(await checksum(root, 'app.invoices'), await checksum(root, 'app.invoices'));
  assert.deepEqual(await snapshot(root, ['app'], mysql.filesDir), await snapshot(root, ['app'], mysql.filesDir));
});

test('H-03 the fault proxy holds a COMMIT for a plain mysql2 client: the transaction stays open on the server until released, then commits or rolls back', async () => {
  await root.exec("CREATE USER 'h3'@'localhost' IDENTIFIED BY 'h3-password-0123456789'; GRANT SELECT, UPDATE ON app.invoices TO 'h3'@'localhost'");
  const proxy = new MysqlProxy(join(mysql.dir, 'h3.sock'), mysql.socket);
  await proxy.start();
  try {
    // Released forward, the COMMIT reaches the server and the row changes; dropped, the
    // server side closes with the transaction open, the server rolls it back, and the row
    // keeps what the first round committed.
    for (const [how, expected] of [['forward', 'held-forward'], ['drop', 'held-forward']] as const) {
      const client = await textConnection({ socketPath: proxy.path, user: 'h3', password: 'h3-password-0123456789' });
      await client.exec('START TRANSACTION');
      await client.exec(`UPDATE app.invoices SET status = 'held-${how}' WHERE id = 7`);
      const fired = proxy.arm('COMMIT', 'hold');
      await assert.rejects(client.exec('COMMIT'), 'the client side is closed while COMMIT is held');
      assert.match(await fired, /holding COMMIT/);
      assert.ok(proxy.holding());
      // The server still has the transaction open, with the row changed in it and nothing committed.
      const open = await openTransactions(root, 'h3');
      assert.equal(open.length, 1, JSON.stringify(open));
      assert.equal(open[0]!.rows_modified, '1');
      assert.equal(await root.value('SELECT status FROM app.invoices WHERE id = 7'), how === 'forward' ? 'open' : 'held-forward');
      proxy.release(how);
      await waitUntil(async () => (await openTransactions(root, 'h3')).length === 0);
      assert.equal(await root.value('SELECT status FROM app.invoices WHERE id = 7'), expected);
      await client.end();
    }
    assert.deepEqual(
      proxy.statements.filter((s) => /invoices|COMMIT/.test(s.text)).map((s) => s.text),
      ["UPDATE app.invoices SET status = 'held-forward' WHERE id = 7", 'COMMIT', "UPDATE app.invoices SET status = 'held-drop' WHERE id = 7"],
      'a held COMMIT that is dropped never reaches the server',
    );
  } finally {
    await proxy.stop();
  }
});

// Eighth round (dispute W-8): `holding()` says whether the test still holds something. When MySQL
// itself ends the held connection (a KILL from another session, which ruling R4-4 asks of Chopmark
// after a lost COMMIT reply), nothing is held any more; until the eighth round it stayed true.
test('H-10 the fault proxy stops holding when the server ends the held connection (KILL from another session), with hold and with keep; release() is then harmless', async () => {
  await root.exec("CREATE USER 'h10'@'localhost' IDENTIFIED BY 'h10-password-0123456789'; GRANT SELECT, UPDATE ON app.invoices TO 'h10'@'localhost'");
  const proxy = new MysqlProxy(join(mysql.dir, 'h10.sock'), mysql.socket);
  await proxy.start();
  try {
    for (const mode of ['hold', 'keep'] as const) {
      const client = await textConnection({ socketPath: proxy.path, user: 'h10', password: 'h10-password-0123456789' });
      await client.exec('START TRANSACTION');
      await client.exec(`UPDATE app.invoices SET status = 'h10-${mode}' WHERE id = 8`);
      const fired = proxy.arm('COMMIT', mode);
      const commit = client.exec('COMMIT');
      commit.catch(() => {});
      await fired;
      assert.ok(proxy.holding(), `${mode}: the COMMIT is held`);
      const open = await openTransactions(root, 'h10');
      assert.equal(open.length, 1, JSON.stringify(open));
      // Another session ends the held connection, as Chopmark's guarded KILL does.
      await root.exec(`KILL ${open[0]!.id}`);
      await waitUntil(async () => (await openTransactions(root, 'h10')).length === 0);
      await waitUntil(async () => !proxy.holding());
      assert.equal(proxy.holding(), false, `${mode}: MySQL ended the held connection, so nothing is held`);
      assert.notEqual(await root.value('SELECT status FROM app.invoices WHERE id = 8'), `h10-${mode}`, 'the killed transaction was rolled back');
      proxy.release('forward');
      assert.notEqual(await root.value('SELECT status FROM app.invoices WHERE id = 8'), `h10-${mode}`, 'a release after the server closed sends nothing');
      await client.end().catch(() => {});
    }
  } finally {
    await proxy.stop();
  }
});

test('H-04 the fault proxy changes the reply to COMMIT for a plain mysql2 client: an ERR instead of the OK, an OK that says a transaction is open, a reply cut short; the server committed each time', async () => {
  const proxy = new MysqlProxy(join(mysql.dir, 'h4.sock'), mysql.socket);
  await proxy.start();
  try {
    let row = 10;
    const commit = async (arming: () => Promise<string>) => {
      row++;
      const client = await textConnection({ socketPath: proxy.path, user: 'h3', password: 'h3-password-0123456789' });
      await client.exec('START TRANSACTION');
      await client.exec(`UPDATE app.invoices SET status = 'committed' WHERE id = ${row}`);
      const fired = arming();
      const outcome = await client.exec('COMMIT').then(
        (r) => ({ ok: r }),
        (e: Error & { errno?: number }) => ({ error: e }),
      );
      await fired;
      await client.end();
      assert.equal(await root.value(`SELECT status FROM app.invoices WHERE id = ${row}`), 'committed', 'the server committed');
      return outcome;
    };
    const err = await commit(() => proxy.arm('COMMIT', 'replace-reply', { payloads: [packets.err(1180, 'HY000', 'Got error during COMMIT (injected)')] }));
    assert.ok('error' in err && err.error.errno === 1180, JSON.stringify(err));
    const inTrans = await commit(() => proxy.arm('COMMIT', 'mutate-reply', { mutate: (p) => withStatus(p, (s) => s | SERVER_STATUS_IN_TRANS) }));
    assert.ok('ok' in inTrans && (inTrans.ok.serverStatus & SERVER_STATUS_IN_TRANS) !== 0, JSON.stringify(inTrans));
    const cut = await commit(() => proxy.arm('COMMIT', 'truncate-reply', { bytes: 3 }));
    assert.ok('error' in cut, 'a reply cut short is an error to the client');
    const plain = await commit(() => Promise.resolve('no fault'));
    assert.ok('ok' in plain && (plain.ok.serverStatus & SERVER_STATUS_IN_TRANS) === 0);
  } finally {
    await proxy.stop();
  }
});

test('H-05 pause-next holds the statement after a chosen one; the metadata lock the first one took is held meanwhile', async () => {
  const proxy = new MysqlProxy(join(mysql.dir, 'h5.sock'), mysql.socket);
  await proxy.start();
  try {
    const client = await textConnection({ socketPath: proxy.path, user: 'h3', password: 'h3-password-0123456789' });
    await client.exec('START TRANSACTION');
    const fired = proxy.arm(/\bWHERE\s+FALSE\b/i, 'pause-next');
    await client.rows('SELECT 1 FROM app.invoices WHERE FALSE');
    const next = client.rows('SELECT status FROM app.invoices WHERE id = 1');
    assert.match(await fired, /pausing SELECT status FROM app\.invoices WHERE id = 1/);
    const locks = await metadataLocks(root, 'app.invoices');
    assert.deepEqual(
      locks.filter((l) => l.user === 'h3').map((l) => [l.type, l.duration, l.status]),
      [['SHARED_READ', 'TRANSACTION', 'GRANTED']],
    );
    proxy.release('forward');
    assert.deepEqual(await next, [['open']]);
    await client.exec('ROLLBACK');
    await client.end();
  } finally {
    await proxy.stop();
  }
});

test('H-06 a crash keeps what was committed and the port; a restart without auto.cnf gives the server a new @@server_uuid', async () => {
  const uuid = await root.value('SELECT @@server_uuid');
  await root.exec("UPDATE app.invoices SET status = 'before crash' WHERE id = 20");
  await root.end();
  const port = mysql.port;
  await mysql.crashAndRestart();
  root = await mysql.root('app');
  assert.equal(await root.value('SELECT status FROM app.invoices WHERE id = 20'), 'before crash');
  assert.equal(await root.value('SELECT @@port'), String(port));
  assert.equal(await root.value('SELECT @@server_uuid'), uuid);
  await root.end();
  await mysql.restart({ newServerUuid: true });
  root = await mysql.root('app');
  const fresh = await root.value('SELECT @@server_uuid');
  assert.notEqual(fresh, uuid);
  assert.match(fresh!, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('H-07 the fake server records what a client sends: a TLS login with fast authentication, and the password in clear after "perform full authentication"', async () => {
  const certs = makeCertificates(mkdtempSync(join(work, 'certs-')));
  for (const login of ['fast-ok', 'full-auth'] as const) {
    const fake = new FakeMysql(login, { tls: certs.server });
    const port = await fake.start();
    try {
      const attempt = await textConnection({
        host: '127.0.0.1',
        port,
        user: 'someone',
        password: 'a-password-the-fake-sees-in-clear',
        ssl: { ca: readFileSync(certs.ca), rejectUnauthorized: true, checkServerIdentity: () => undefined },
      }).then(
        async (c) => {
          await c.end();
          return 'connected';
        },
        (e: Error) => e.message,
      );
      assert.ok(fake.events.includes('ssl request') && fake.events.includes('tls') && fake.events.includes('handshake response'), fake.events.join(' | '));
      assert.equal(fake.responses[0]!.user, 'someone');
      assert.equal(fake.responses[0]!.plugin, 'caching_sha2_password');
      assert.equal(fake.responses[0]!.authResponse.length, 32, 'a SHA-256 scramble');
      if (login === 'full-auth') {
        assert.deepEqual(fake.clearPasswords, ['a-password-the-fake-sees-in-clear'], `mysql2 gave: ${attempt}`);
      } else {
        assert.deepEqual(fake.clearPasswords, []);
        assert.ok(fake.events.some((e) => e.startsWith('query ')) || attempt === 'connected', `${attempt}: ${fake.events.join(' | ')}`);
      }
    } finally {
      await fake.stop();
    }
  }
});

test('H-08 the inspection helpers see what they say: data locks, statements of other connections, the general log of an account', async () => {
  const mark = await historyMark(root);
  const client = await textConnection({ socketPath: mysql.socket, user: 'h3', password: 'h3-password-0123456789' });
  await client.exec('START TRANSACTION');
  await client.rows('SELECT * FROM app.invoices WHERE id = 30 FOR UPDATE');
  const locks = await dataLocks(root, 'h3');
  assert.deepEqual(
    locks.map((l) => [l.table, l.type, l.mode, l.data]),
    [['app.invoices', 'RECORD', 'X,REC_NOT_GAP', '30'], ['app.invoices', 'TABLE', 'IX', null]],
  );
  await client.exec('ROLLBACK');
  await client.end();
  const statements = await statementsSince(root, mark, [root]);
  assert.ok(statements.some((s) => s.sql === 'SELECT * FROM app.invoices WHERE id = 30 FOR UPDATE' && s.errno === '0'), JSON.stringify(statements));
  assert.ok(!statements.some((s) => /historyMark|performance_schema/.test(s.sql ?? '')), 'the test\'s own statements are left out');
  // The general log of the account: this connection whole, from its Connect entry to its Quit,
  // in the order the server wrote it (the session changed its time zone half way).
  const log = (await generalLogOf(root, 'h3')).filter((e) => e.thread === String(client.id));
  const start = log.map((e) => e.command).lastIndexOf('Connect');
  assert.ok(start >= 0, 'the Connect entry is found');
  assert.deepEqual(
    log.slice(start).map((e) => [e.command, e.argument]),
    [
      ['Connect', 'h3@localhost on  using Socket'],
      ['Query', 'SELECT CONNECTION_ID(), PS_CURRENT_THREAD_ID()'],
      ['Query', "SET time_zone = '+00:00', character_set_results = utf8mb4"],
      ['Query', 'START TRANSACTION'],
      ['Query', 'SELECT * FROM app.invoices WHERE id = 30 FOR UPDATE'],
      ['Query', 'ROLLBACK'],
      ['Quit', ''],
    ],
  );
});

test('H-09 stopping a server ends its process and removes its directory', async () => {
  const other = await startMysql();
  const pid = other.pid();
  const dir = other.dir;
  await other.stop();
  assert.equal(existsSync(dir), false);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

// Fails when: the margin for reads over a 20 MB value is not 3 s times this machine's time over the reference's 1,100 ms, or falls below 3 s, or a measurement that is no time is taken.
test('H-11 the margin for a read over a 20 MB value: 3 s at the reference time or faster, in proportion when slower; a time that is none is refused', () => {
  assert.equal(marginFor(1100), 3000);
  assert.equal(marginFor(550), 3000);
  assert.equal(marginFor(2200), 6000);
  for (const none of [0, -1, NaN, Infinity, -Infinity]) assert.throws(() => marginFor(none), /must be a positive number/, String(none));
});

// Fails when: the bound does not use the margin the read was measured under, or a failure does not say which margin it was and the measurement behind it.
test('H-12 the time bound uses the margin of the read, flat or measured, and a failure names it', () => {
  const read = (goneAfter: number, margin: Cost['margin']): Cost => ({ answers: [], goneAfter, memory: 0, margin, reached: 1 });
  const slow = { ms: marginFor(2200), measuredMs: 2200 };
  assertBounded(read(3300, FLAT_MARGIN), 300, 1, 'flat');
  assert.throws(() => assertBounded(read(3301, FLAT_MARGIN), 300, 1, 'flat'), /3301 ms after it began \(time limit 300 ms \+ 3000 ms\)/);
  assertBounded(read(6300, slow), 300, 1, 'slow');
  assert.throws(() => assertBounded(read(6301, slow), 300, 1, 'slow'), /6301 ms after it began \(time limit 300 ms \+ 6000 ms, .*in 2200 ms/);
  assert.throws(() => assertBounded(read(-1, slow), 300, 1, 'slow'), /more than a minute/);
});

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out.');
    await new Promise((r) => setTimeout(r, 50));
  }
}
