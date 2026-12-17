// Design section 16.1, "Login" (second review, new defect 1 and finding 5):
// Chopmark must never send a password, or run a statement, on a connection
// whose server has not proved itself.
//   - The reader and writer accept only SCRAM-SHA-256 with a verified final
//     proof. A server that lets them in without asking, or asks for a
//     cleartext or MD5 password, is left with nothing beyond the startup message.
//   - The owner's connection at init: with a password, SCRAM is required,
//     unless the connection is encrypted with a verified certificate
//     (verify-ca or verify-full); then the server's other password methods are
//     accepted. A login with no challenge at all is accepted only when the
//     connection string carries no password and the host is this machine.
// A fake server that misbehaves on purpose records what Chopmark sent.

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { issueServerCertificate, makeCertificates, type Certificates } from './helpers/certs.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { FakePostgres, type FakeBehaviour, type FakeOptions } from './helpers/fake-postgres.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const PASSWORD = 'owner-secret-never-sent';
let cluster: Cluster;
let work: string;
let certs: Certificates;
let appUrl: string;

before(async () => {
  cluster = await startCluster();
  work = join(cluster.dir, 'work');
  mkdirSync(work);
  mkdirSync(join(work, 'certs'));
  certs = makeCertificates(join(work, 'certs'));
  appUrl = await createAppDatabase(cluster, 'app', 'CREATE TABLE t (id integer PRIMARY KEY, v text);');
});

after(() => {
  cluster?.stop();
});

async function withFake<T>(behaviour: FakeBehaviour, options: FakeOptions, run: (fake: FakePostgres, port: number) => Promise<T>): Promise<T> {
  const fake = new FakePostgres(behaviour, options);
  const port = await fake.start();
  try {
    return await run(fake, port);
  } finally {
    await fake.stop();
  }
}

let counter = 0;
function initAgainst(url: string) {
  counter++;
  return runCli(['init', '--dir', join(work, `init-${counter}`), '--tables', 'public.t', '--apply'], {
    cwd: work,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
    timeoutMs: 30_000,
  });
}

const sentPassword = (fake: FakePostgres) => fake.events.some((e) => e.startsWith('password '));
const sentQuery = (fake: FakePostgres) => fake.events.some((e) => e.startsWith('query '));

// ---- the owner's connection at init ------------------------------------------------

test('login, owner: a server that lets Chopmark in without asking, although the connection string has a password, is left with nothing beyond the startup message', async () => {
  await withFake('trust', {}, async (fake, port) => {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.deepEqual(fake.afterStartup(), [], `Chopmark went on with a server that never asked for the password: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /without asking for a password/);
  });
});

for (const [behaviour, what] of [['cleartext', /cleartext password/], ['md5', /MD5 password/]] as const) {
  test(`login, owner: a server that asks for ${behaviour === 'md5' ? 'an MD5' : 'a cleartext'} password over an unencrypted connection never receives it`, async () => {
    await withFake(behaviour, {}, async (fake, port) => {
      const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.deepEqual(fake.afterStartup(), [], `Chopmark sent something after the startup message: ${fake.events.join(' | ')}`);
      assert.match(unwrapped(result.stderr), what);
      assert.match(unwrapped(result.stderr), /verify-ca or verify-full/);
    });
  });
}

test('login, owner: a cleartext password is not sent over encryption whose certificate was not verified (sslmode=require)', async () => {
  await withFake('cleartext', { tls: certs.server }, async (fake, port) => {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app?sslmode=require`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.some((e) => e.startsWith('tls servername')), `the connection was not encrypted: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.afterStartup(), [], `Chopmark sent something after the startup message: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /cleartext password/);
  });
});

test('login, owner: over a verified certificate (verify-full), a cleartext password is accepted', async () => {
  await withFake('cleartext', { tls: certs.server }, async (fake, port) => {
    await initAgainst(`postgres://owner:${PASSWORD}@localhost:${port}/app?sslmode=verify-full&sslrootcert=${encodeURIComponent(certs.ca)}`);
    assert.ok(fake.events.includes(`password ${PASSWORD}`), `the password was not sent over the verified connection: ${fake.events.join(' | ')}`);
    assert.ok(sentQuery(fake), 'Chopmark went on after the login');
  });
});

test('login, owner: over a verified certificate (verify-ca), an MD5 password is accepted', async () => {
  await withFake('md5', { tls: certs.server }, async (fake, port) => {
    await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app?sslmode=verify-ca&sslrootcert=${encodeURIComponent(certs.ca)}`);
    assert.ok(fake.events.some((e) => /^password md5[0-9a-f]{32}$/.test(e)), `no MD5 password was sent: ${fake.events.join(' | ')}`);
    assert.ok(sentQuery(fake), 'Chopmark went on after the login');
  });
});

test('login, owner: with no password in the connection string, a server on this machine that asks nothing is accepted', async () => {
  await withFake('trust', {}, async (fake, port) => {
    await initAgainst(`postgres://owner@127.0.0.1:${port}/app`);
    assert.ok(sentQuery(fake), `Chopmark did not go on with a local server that trusts it: ${fake.events.join(' | ')}`);
  });
});

test('login, owner: a server on another machine that asks nothing is refused, even with no password given', async (t) => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  if (!address) {
    t.skip('this machine has no address other than loopback');
    return;
  }
  // Design section 21.3: another machine is reached only with sslmode=verify-full, so the
  // server's certificate names its address.
  const remote = issueServerCertificate(certs, 'remote', `IP:${address}`);
  await withFake('trust', { tls: remote, host: address }, async (fake, port) => {
    const result = await initAgainst(`postgres://owner@${address}:${port}/app?sslmode=verify-full&sslrootcert=${encodeURIComponent(certs.ca)}`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.some((e) => e.startsWith('tls servername')), `the connection was not encrypted: ${fake.events.join(' | ')}`);
    assert.deepEqual(fake.afterStartup(), [], `Chopmark went on with a remote server that asked nothing: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /only from a server on this machine/);
  });
});

test('encryption, design section 21.3: for a server on another machine every mode but verify-full is refused before any connection is made', async (t) => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  if (!address) {
    t.skip('this machine has no address other than loopback');
    return;
  }
  const root = encodeURIComponent(certs.ca);
  for (const [mode, extra] of [
    ['disable', ''],
    ['allow', ''],
    ['prefer', ''],
    ['require', ''],
    ['require', `&sslrootcert=${root}`],
    ['verify-ca', `&sslrootcert=${root}`],
  ] as const) {
    await withFake('scram', { tls: certs.server, host: address }, async (fake, port) => {
      const result = await initAgainst(`postgres://owner:${PASSWORD}@${address}:${port}/app?sslmode=${mode}${extra}`);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.deepEqual(fake.events, [], `sslmode=${mode}${extra}: Chopmark connected: ${fake.events.join(' | ')}`);
      if (mode === 'allow') {
        assert.match(unwrapped(result.stderr), /sslmode=allow/);
      } else {
        assert.match(unwrapped(result.stderr), new RegExp(`The connection string asks for sslmode=${mode}, but ${address.replaceAll('.', '\\.')} is not this machine, `));
        assert.match(unwrapped(result.stderr), new RegExp(`Chopmark made no connection\\. For a database on another machine only sslmode=verify-full is accepted; sslmode=${mode} is not supported in this release\\.`));
      }
      assert.ok(!unwrapped(result.stderr).includes(PASSWORD), 'the password was printed');
    });
  }
});

test('login, owner: with no password in the connection string, a server that asks for one gets nothing', async () => {
  for (const behaviour of ['cleartext', 'md5', 'scram'] as const) {
    await withFake(behaviour, { password: PASSWORD }, async (fake, port) => {
      const result = await initAgainst(`postgres://owner@127.0.0.1:${port}/app`);
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.deepEqual(fake.afterStartup(), [], `${behaviour}: ${fake.events.join(' | ')}`);
      assert.match(unwrapped(result.stderr), /the connection string has none/);
    });
  }
});

// ---- the reader and the writer -------------------------------------------------------

/** A data directory set up against the real cluster, then pointed at the fake server for one role. */
async function setUpFor(role: 'reader' | 'writer', fakePort: number): Promise<string> {
  counter++;
  const dir = join(work, `serve-${counter}`);
  const result = await runCli(['init', '--dir', dir, '--role-prefix', `r${counter}`, '--tables', 'public.t', '--apply'], {
    cwd: work,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const configPath = join(dir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const key = role === 'reader' ? 'readerUrl' : 'writerUrl';
  config[key] = String(config[key]).replace(`:${cluster.port}/`, `:${fakePort}/`);
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  return dir;
}

for (const role of ['reader', 'writer'] as const) {
  for (const behaviour of ['trust', 'cleartext', 'md5'] as const) {
    test(`login, ${role}: a server that ${behaviour === 'trust' ? 'asks for no password' : `asks for ${behaviour === 'md5' ? 'an MD5' : 'a cleartext'} password`} gets nothing beyond the startup message`, async () => {
      await withFake(behaviour, {}, async (fake, port) => {
        const dir = await setUpFor(role, port);
        const result = await runCli(['serve', '--dir', dir, '--port', String(await freePort())], { cwd: work, timeoutMs: 20_000 });
        assert.equal(result.code, 1, result.stdout + result.stderr);
        assert.ok(fake.events.includes('startup'), `serve did not reach the fake server as the ${role}: ${fake.events.join(' | ')}`);
        assert.deepEqual(fake.afterStartup(), [], `Chopmark sent something after the startup message as the ${role}: ${fake.events.join(' | ')}`);
        assert.ok(!sentPassword(fake));
        assert.match(unwrapped(result.stderr), /SCRAM-SHA-256/);
        assert.doesNotMatch(result.stdout, /Review page:/);
      });
    });
  }
}
