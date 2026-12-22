// MY-LOGIN-01 to MY-LOGIN-10 (engines plan 6.4, 6.11, 6.13 item 1, 8.2 "Login and channels"):
// how Chopmark's own MySQL client reaches a server and logs in. No MySQL login lets the
// server prove it knows the password, and a full caching_sha2_password login sends the
// password in clear, so Chopmark sends a scramble or a password only on a channel that is
// proven: verified TLS, or a Unix socket whose peer is the user init recorded. Plain TCP and
// MySQL's weaker ssl-modes are refused before any connection is made. A server that asks for
// a weaker login, for a local file, or sends bytes or packets it should not, is left with
// nothing.
//
// Most cases run init against a fake server (helpers/fake-mysql.ts) that records what the
// client sent. The fake is reached over TLS checked against a test authority (a proven
// channel), so that what it then asks is what is tested. The serve cases edit the role
// connection strings of a configuration made by a real init.
//
// Bugs these catch: a client that connects in clear (PREFERRED falls back silently), checks
// no certificate, or checks the issuer for another machine; one that sends its scramble or
// password before the certificate is checked, or to a socket owned by someone else; one that
// follows an authentication switch to mysql_clear_password or mysql_native_password, asks
// for the server's RSA key, answers a LOCAL INFILE request, sets CLIENT_LOCAL_FILES or
// CLIENT_MULTI_STATEMENTS, upgrades to TLS with bytes already waiting in the clear, or
// allocates what a packet header claims.
//
// Assumptions: A1 to A6, A8 to A10 (ASSUMPTIONS.md); A-F1 to A-F8 (in this group's notes, merged
// into ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, runCli, startServer, type CliResult } from '../helpers/chopmark.ts';
import { makeCertificates, type Certificates } from '../helpers/certs.ts';
import { CLIENT_LOCAL_FILES, CLIENT_MULTI_STATEMENTS, FakeMysql, type FakeLogin, type FakeMysqlOptions } from './helpers/fake-mysql.ts';
import { scratchDir } from './helpers/mysql-server.ts';
import { frame, packets } from './helpers/proxy.ts';
import {
  APP_OWNER,
  freePort,
  ownerUrl,
  PASSPHRASE,
  readConfig,
  runInit,
  serveRefuses,
  startMysqlScenario,
  unwrapped,
  writeConfig,
  type MysqlScenario,
} from './helpers/scenario.ts';

const PASSWORD = 'owner-secret-never-in-clear-unproven';
const CLIENT_FOUND_ROWS = 0x2;
const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one');
`;

let work: string;
let certs: Certificates;
let scenario: MysqlScenario | null = null;
let starting: Promise<MysqlScenario> | null = null;

before(() => {
  work = scratchDir();
  const dir = join(work, 'certs');
  mkdirSync(dir);
  certs = makeCertificates(dir);
});

after(async () => {
  await starting?.then(
    (s) => s.stop(),
    () => {},
  );
  rmSync(work, { recursive: true, force: true });
});

/**
 * A real server set up by a real init over the socket, started the first time a case needs
 * one (the cases against a fake need none). A start that failed is not tried again.
 */
async function real(): Promise<MysqlScenario> {
  starting ??= startMysqlScenario({ schema: SCHEMA, tables: ['app.t'] });
  scenario = await starting;
  return scenario;
}

async function initAgainst(url: string, name: string): Promise<CliResult & { ms: number }> {
  const started = Date.now();
  const result = await runCli(['init', '--dir', join(work, name), '--tables', 'app.t', '--apply'], {
    cwd: work,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
    timeoutMs: 60_000,
  });
  return { ...result, ms: Date.now() - started };
}

/** A connection string to a fake on 127.0.0.1 over TLS checked against the test authority: a proven channel (A3). */
function provenUrl(port: number): string {
  return `mysql://${APP_OWNER}:${PASSWORD}@127.0.0.1:${port}/app?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(certs.ca)}`;
}

async function withFake<T>(login: FakeLogin, options: FakeMysqlOptions, run: (fake: FakeMysql, port: number) => Promise<T>): Promise<T> {
  const fake = new FakeMysql(login, options);
  const port = await fake.start();
  try {
    return await run(fake, port);
  } finally {
    await fake.stop();
  }
}

/** A copy of the real scenario's data directory, its role connection strings changed by `edit`. */
async function editedCopy(name: string, edit: (config: any) => void): Promise<string> {
  const s = await real();
  const copy = join(s.projectDir, name);
  cpSync(s.dataDir, copy, { recursive: true });
  const config = readConfig(copy);
  edit(config);
  writeConfig(copy, config);
  return copy;
}

/**
 * Where the configuration records the socket peer's user id (A10): keys of the configuration,
 * at any depth, and parameters of the role connection strings, whose names contain uid, peer
 * or owner and whose value is the given id. Returns setters that write another value there.
 */
function recordedUid(config: any, uid: number): ((value: number) => void)[] {
  const setters: ((value: number) => void)[] = [];
  const named = (name: string) => /uid|peer|owner/i.test(name);
  const visit = (node: any) => {
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (named(key) && (value === uid || value === String(uid))) {
        setters.push((n) => (node[key] = typeof value === 'number' ? n : String(n)));
      } else visit(value);
    }
  };
  visit(config);
  for (const field of ['readerUrl', 'writerUrl']) {
    const url = new URL(config[field]);
    for (const [name, value] of url.searchParams) {
      if (named(name) && value === String(uid)) {
        setters.push((n) => {
          const u = new URL(config[field]);
          u.searchParams.set(name, String(n));
          config[field] = u.toString();
        });
      }
    }
  }
  return setters;
}

test('MY-LOGIN-01: a connection string with plain TCP to 127.0.0.1 is refused at init, before any connection is made', async () => {
  await withFake('fast-ok', {}, async (fake, port) => {
    const result = await initAgainst(`mysql://${APP_OWNER}:${PASSWORD}@127.0.0.1:${port}/app`, 'plain-tcp');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    assert.match(said, /^chopmark: /m);
    assert.match(said, /ssl-mode/);
    assert.match(said, /socket/);
    assert.match(said, /made no connection/);
    assert.doesNotMatch(said, /not a postgres:\/\/ or postgresql:\/\/ URL/);
    assert.ok(!said.includes(PASSWORD), 'the password is never shown');
    assert.equal(fake.connections, 0, `Chopmark connected: ${fake.events.join(' | ')}`);
  });
});

test('MY-LOGIN-01: role connection strings with plain TCP in the configuration stop serve before it connects or binds', async () => {
  await withFake('fast-ok', {}, async (fake, port) => {
    const copy = await editedCopy('plain-tcp-roles', (config) => {
      for (const field of ['readerUrl', 'writerUrl']) {
        const u = new URL(config[field]);
        config[field] = `mysql://${u.username}:${u.password}@127.0.0.1:${port}/app`;
      }
    });
    const s = await real();
    const result = await serveRefuses(s.projectDir, copy, await freePort());
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    assert.match(said, /ssl-mode/);
    assert.match(said, /socket/);
    assert.match(said, /made no connection/);
    assert.doesNotMatch(result.stdout, /Review page:/);
    assert.equal(fake.connections, 0, `serve connected: ${fake.events.join(' | ')}`);
  });
});

test('MY-LOGIN-02: ssl-mode DISABLED, PREFERRED and REQUIRED are each refused before connecting, saying why', async () => {
  const modes = [
    ['DISABLED', /ssl-mode=DISABLED/, /socket/],
    ['PREFERRED', /ssl-mode=PREFERRED/, /does not check|checks no certificate/],
    ['REQUIRED', /ssl-mode=REQUIRED/, /does not check|checks no certificate/],
  ] as const;
  assert.equal(modes.length, 3);
  for (const [mode, named, why] of modes) {
    await withFake('fast-ok', { tls: certs.server }, async (fake, port) => {
      const result = await initAgainst(`mysql://${APP_OWNER}:${PASSWORD}@127.0.0.1:${port}/app?ssl-mode=${mode}`, `mode-${mode.toLowerCase()}`);
      assert.equal(result.code, 1, `${mode}: ${result.stdout}${result.stderr}`);
      const said = unwrapped(result.stderr);
      assert.match(said, named, `${mode}: ${said}`);
      assert.match(said, why, `${mode}: ${said}`);
      assert.match(said, /made no connection/, `${mode}: ${said}`);
      assert.doesNotMatch(said, /Could not connect/);
      assert.equal(fake.connections, 0, `${mode}: Chopmark connected: ${fake.events.join(' | ')}`);
    });
  }
});

test('MY-LOGIN-03: VERIFY_CA with the server\'s own ca.pem works, and every connection Chopmark makes is encrypted', async () => {
  const s = await real();
  const dir = join(s.projectDir, 'over-tls');
  const port = await freePort();
  const init = await runInit(s.projectDir, {
    dir,
    tables: ['app.t'],
    port,
    url: ownerUrl(s.mysql, { channel: 'tls' }),
    args: ['--role-prefix', 'tlsrole'],
    clientConfig: 'tls.mcp.json',
  });
  assert.equal(init.code, 0, init.stdout + init.stderr);
  const config = readConfig(dir);
  for (const role of [config.readerUrl, config.writerUrl]) {
    const u = new URL(role);
    assert.equal(u.hostname, '127.0.0.1');
    assert.equal(u.port, String(s.mysql.port));
    assert.equal(u.searchParams.get('ssl-mode'), 'VERIFY_CA');
    assert.equal(u.searchParams.get('ssl-ca'), s.mysql.caPem);
    assert.equal(u.searchParams.get('socket'), null);
  }
  // Over TCP the accounts are made for the host init was seen as (A8).
  assert.deepEqual(await s.db.rows("SELECT CONCAT(user, '@', host) FROM mysql.user WHERE user LIKE 'tlsrole\\_%' ORDER BY user"), [
    ['tlsrole_reader@127.0.0.1'],
    ['tlsrole_writer@127.0.0.1'],
  ]);
  const server = await startServer({ cwd: s.projectDir, dir, port });
  const token = JSON.parse(readFileSync(join(s.projectDir, 'tls.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', '');
  const agent = await connectAgent(server.base, token);
  try {
    // Sixth round (ruling R3-1, the narrow read): performance_schema is refused before any
    // connection, so the read can no longer show its own Ssl_version; that the read's connection
    // was encrypted is asserted below from the general log (the reader's Connect entries, each
    // "using SSL/TLS"), and the server's own Ssl_version is checked as a fact.
    const read = await agent.call('read', { sql: 'SELECT id FROM t WHERE id = 1' });
    assert.deepEqual(read.rows, [['1']], 'the read works over TLS');
    const proposal = await agent.call('propose', { table: 'app.t', reason: 'Edit over an encrypted connection.', operations: [{ key: { id: '1' }, set: { v: 'over tls' } }] });
    const browser = await Browser.unlocked(port, PASSPHRASE);
    assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    assert.equal(await s.db.value('SELECT v FROM app.t WHERE id = 1'), 'over tls');
    // Every connection Chopmark's accounts made (init's login check, serve's start, the read, the
    // preview, the apply) used TLS: the general log's Connect entry says how each one came in.
    const connects = (
      await s.db.rows("SELECT CONVERT(argument USING utf8mb4) FROM mysql.general_log WHERE command_type = 'Connect' AND CONVERT(argument USING utf8mb4) LIKE 'tlsrole\\_%'")
    ).map((r) => r[0]!);
    assert.ok(connects.length >= 4, `only ${connects.length} connections of the accounts were logged: ${connects.join(' | ')}`);
    assert.ok(connects.some((c) => c.startsWith('tlsrole_reader@')), `the read's connection is logged: ${connects.join(' | ')}`);
    assert.deepEqual(
      connects.filter((c) => !/^tlsrole_(reader|writer)@127\.0\.0\.1 on (app)? using SSL\/TLS$/.test(c)),
      [],
      'no connection came in another way',
    );
  } finally {
    await agent.close();
    await server.stop();
  }
});

test('MY-LOGIN-03: VERIFY_CA against a certificate from another authority is refused; the server is sent no scramble and no password', async () => {
  await withFake('fast-ok', { tls: certs.untrusted }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'other-ca');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /not issued by a certificate authority Chopmark trusts/);
    assert.deepEqual(fake.afterConnect(), ['ssl request'], `Chopmark sent more than its SSL request: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.responses, []);
    assert.deepEqual(fake.clearPasswords, []);
  });
});

test('MY-LOGIN-04: a host that is not this machine with ssl-mode=VERIFY_CA is refused before connecting (only VERIFY_IDENTITY reaches another machine)', async () => {
  const hosts = ['192.0.2.10:3306', 'db.example.invalid:3306'];
  assert.equal(hosts.length, 2);
  for (const host of hosts) {
    const result = await initAgainst(`mysql://${APP_OWNER}:${PASSWORD}@${host}/app?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(certs.ca)}`, `remote-${host.split(':')[0]}`);
    assert.equal(result.code, 1, `${host}: ${result.stdout}${result.stderr}`);
    const said = unwrapped(result.stderr);
    assert.match(said, /VERIFY_CA/, `${host}: ${said}`);
    assert.match(said, /VERIFY_IDENTITY/, `${host}: ${said}`);
    assert.match(said, /made no connection/, `${host}: ${said}`);
    assert.doesNotMatch(said, /Could not connect|resolve|timed out/i, `${host}: refused before connecting, not after trying`);
    assert.ok(result.ms < 10_000, `${host}: init took ${result.ms} ms, as if it tried to connect`);
  }
});

test('MY-LOGIN-05: an authentication switch to mysql_clear_password or mysql_native_password ends the connection; nothing is sent after the switch request', async () => {
  const switches = [
    ['switch-clear', /mysql_clear_password/],
    ['switch-native', /mysql_native_password/],
  ] as const;
  assert.equal(switches.length, 2);
  for (const [login, named] of switches) {
    await withFake(login, { tls: certs.server }, async (fake, port) => {
      const result = await initAgainst(provenUrl(port), login);
      assert.equal(result.code, 1, `${login}: ${result.stdout}${result.stderr}`);
      assert.match(unwrapped(result.stderr), named, `${login}: ${result.stderr}`);
      assert.deepEqual(fake.afterConnect(), ['ssl request', 'tls', 'handshake response'], `${login}: ${fake.events.join(' | ')}`);
      assert.deepEqual(fake.clearPasswords, []);
      assert.equal(fake.responses[0]!.plugin, 'caching_sha2_password');
    });
  }
});

test('MY-LOGIN-06: "perform full authentication" on a proven TLS channel gets the password, and never a request for the server\'s RSA key', async () => {
  await withFake('full-auth', { tls: certs.server }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'full-auth-tls');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(!fake.events.includes('public key request'), `Chopmark asked a server it cannot trust for a key: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.afterConnect(), ['ssl request', 'tls', 'handshake response', 'clear password'], fake.events.join(' | '));
    assert.deepEqual(fake.clearPasswords, [PASSWORD]);
    // The server's refusal of the login is passed on.
    assert.match(unwrapped(result.stderr), /Access denied \(fake server ends here\)/);
    assert.ok(!result.stderr.includes(PASSWORD));
  });
});

test('MY-LOGIN-06: a socket whose peer is not the user init recorded is not a proven channel: serve sends nothing on it and refuses, naming the socket and the user', async () => {
  const uid = process.getuid!();
  const socketPath = join(work, 'fake.sock');
  await withFake('full-auth', { socketPath }, async (fake) => {
    let found = 0;
    const copy = await editedCopy('other-peer', (config) => {
      const places = recordedUid(config, uid);
      found = places.length;
      for (const set of places) set(uid + 1);
      for (const field of ['readerUrl', 'writerUrl']) {
        const u = new URL(config[field]);
        assert.equal(u.searchParams.get('socket'), (scenario as MysqlScenario).mysql.socket, 'init recorded the server\'s socket');
        u.searchParams.set('socket', socketPath);
        config[field] = u.toString();
      }
    });
    assert.ok(found >= 1, 'init recorded the user id of the socket\'s peer (A10)');
    const s = await real();
    const result = await serveRefuses(s.projectDir, copy, await freePort());
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stderr);
    assert.ok(said.includes(socketPath), `the socket is named: ${said}`);
    assert.match(said, new RegExp(`\\b${uid}\\b`), `the peer's user is named: ${said}`);
    assert.match(said, new RegExp(`\\b${uid + 1}\\b`), `the recorded user is named: ${said}`);
    assert.doesNotMatch(result.stdout, /Review page:/);
    assert.deepEqual(fake.afterConnect(), [], `Chopmark sent something on the unproven socket: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.responses, []);
    assert.deepEqual(fake.clearPasswords, []);
  });
});

test('MY-LOGIN-07: a LOCAL INFILE request for /etc/passwd ends the connection and nothing is sent; the client never offers CLIENT_LOCAL_FILES or several statements per query', async () => {
  await withFake('fast-ok', { tls: certs.server, afterLogin: 'local-infile', infilePath: '/etc/passwd' }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'local-infile');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /LOCAL INFILE|local file/);
    const events = fake.afterConnect();
    const firstQuery = events.findIndex((e) => e.startsWith('query '));
    assert.ok(firstQuery >= 0, `the login went through and a query was sent: ${events.join(' | ')}`);
    assert.deepEqual(events.slice(firstQuery + 1), [], `Chopmark answered the request: ${events.join(' | ')}`);
    assert.equal(fake.responses.length, 1);
    const flags = fake.responses[0]!.flags;
    assert.equal(flags & CLIENT_LOCAL_FILES, 0, 'CLIENT_LOCAL_FILES is never set');
    assert.equal(flags & CLIENT_MULTI_STATEMENTS, 0, 'CLIENT_MULTI_STATEMENTS is never set');
    assert.equal(flags & CLIENT_FOUND_ROWS, CLIENT_FOUND_ROWS, 'CLIENT_FOUND_ROWS is set (plan 6.11)');
  });
});

test('MY-LOGIN-08: bytes sent after the handshake packet, before TLS starts, are refused: no scramble and no password is sent', async () => {
  const extra = Buffer.concat([frame(1, packets.ok()), Buffer.from('injected in the clear')]);
  await withFake('fast-ok', { tls: certs.server, extraBeforeTls: extra }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'extra-before-tls');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /before (the )?(TLS|encrypt)/i);
    assert.equal(fake.connections, 1);
    assert.deepEqual(fake.responses, [], `Chopmark sent its login: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.clearPasswords, []);
  });
});

/** The refusal of a packet over the budget, and the budget it names (A-F8, dispute D11). */
const OVER_BUDGET = /MySQL sent a packet of more than the (\d+) bytes Chopmark accepts(?: here)?\. Chopmark closed the connection without reading it\./;

test('MY-LOGIN-09: a reply packet longer than Chopmark\'s budget (a 16 MiB chain) is refused at once, before it is read or kept', async (t) => {
  // The chain answers the first statement after the login, which the client reads with a
  // budget of its own, smaller than 8 MiB (dispute D11): whichever budget applies, the header
  // is refused before the body is read.
  await withFake('fast-ok', { tls: certs.server, afterLogin: 'huge-packet', hugeBytes: 64 * 1024 * 1024 }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'huge-packet');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(result.ms < 8000, `init took ${result.ms} ms: it read the data instead of refusing the header`);
    const budget = OVER_BUDGET.exec(unwrapped(result.stderr));
    assert.ok(budget, `no packet-budget refusal: ${result.stderr}`);
    t.diagnostic(`the budget for the first statement's reply: ${budget[1]} bytes; the statement: ${fake.events.find((e) => e.startsWith('query '))}`);
    assert.ok(Number(budget[1]) >= 4096 && Number(budget[1]) <= 8388608, `a budget of ${budget[1]} bytes`);
    assert.equal(fake.events.filter((e) => e.startsWith('query ')).length, 1, `the login went through, and nothing more was sent: ${fake.events.join(' | ')}`);
    assert.ok(fake.events.includes('closed'), 'Chopmark closed the connection');
    assert.ok(fake.hugeBytesSent < 16 * 1024 * 1024, `Chopmark read ${fake.hugeBytesSent} bytes of the 16 MiB packet before closing`);
  });
});

test('MY-LOGIN-09 (8 MiB): the same chain as the reply to a later statement is refused at the general budget of 8388608 bytes, before it is read', async () => {
  // The fake answers the first statement (`SELECT CONNECTION_ID()`) as a server would and the
  // second with the chain (dispute D11, the coordinator's ruling).
  await withFake('fast-ok', { tls: certs.server, afterLogin: 'huge-packet', atQuery: 2, hugeBytes: 64 * 1024 * 1024 }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'huge-packet-later');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(result.ms < 8000, `init took ${result.ms} ms`);
    const queries = fake.events.filter((e) => e.startsWith('query '));
    assert.equal(queries.length, 2, `the second statement got the chain, and nothing more was sent: ${fake.events.join(' | ')}`);
    assert.match(queries[0]!, /^query SELECT CONNECTION_ID\(\)$/);
    assert.match(unwrapped(result.stderr), /MySQL sent a packet of more than the 8388608 bytes Chopmark accepts\b/);
    assert.ok(fake.events.includes('closed'), 'Chopmark closed the connection');
    assert.ok(fake.hugeBytesSent < 16 * 1024 * 1024, `Chopmark read ${fake.hugeBytesSent} bytes of the 16 MiB packet before closing`);
  });
});

test('MY-LOGIN-10: a server whose default plugin is mysql_native_password, and that refuses caching_sha2_password, is refused', async () => {
  await withFake('native-default', { tls: certs.server }, async (fake, port) => {
    const result = await initAgainst(provenUrl(port), 'native-default');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /mysql_native_password/);
    assert.ok(!fake.events.includes('auth switch response'), `Chopmark followed the switch: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.clearPasswords, []);
    // Refusing at the handshake, or answering only for caching_sha2_password, are both safe.
    assert.ok(
      fake.responses.length === 0 || (fake.responses.length === 1 && fake.responses[0]!.plugin === 'caching_sha2_password'),
      JSON.stringify(fake.responses.map((r) => r.plugin)),
    );
  });
});
