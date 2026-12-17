// Design section 16.1, "Certificates" and "Login" (second review, new defects
// 4 and 8):
//   - verify-ca verifies the chain and the validity itself, and never accepts
//     a certificate because only its name was wrong: an expired certificate
//     with a wrong name is refused, and so is one from an untrusted issuer;
//     a trusted, valid certificate with a wrong name is accepted under
//     verify-ca and refused under verify-full.
//   - sslsni is honoured: sslsni=0 sends no server name.
//   - The per-user root certificate file (~/.postgresql/root.crt) is used as
//     PostgreSQL's own client uses it, and sslrootcert=system as PostgreSQL 16
//     documents it.
//   - Errors while loading the system's trusted roots are reported.
//   - Connection parameters Chopmark does not honour exactly are refused.
//   - The owner may log in with a cleartext password over a verified
//     certificate (a real server), and not over an unverified one.

import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { makeCertificates, type Certificates } from './helpers/certs.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, startCluster, type Cluster } from './helpers/cluster.ts';
import { FakePostgres } from './helpers/fake-postgres.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'before');
`;
const PASSWORD = 'owner-secret-for-tls';

let certCluster: Cluster;
let tlsCluster: Cluster;
let certs: Certificates;
let work: string;

before(async () => {
  certCluster = await startCluster();
  work = join(certCluster.dir, 'work');
  mkdirSync(work);
  mkdirSync(join(work, 'certs'));
  certs = makeCertificates(join(work, 'certs'));
  tlsCluster = await startCluster({
    settings: ['ssl=on', `ssl_cert_file=${certs.server.cert}`, `ssl_key_file=${certs.server.key}`],
    // The owner logs in with a cleartext password, only over encryption; Chopmark's roles with SCRAM.
    hba: [`hostssl app ${APP_OWNER} 127.0.0.1/32 password`],
  });
  await createAppDatabase(tlsCluster, 'app', SCHEMA);
});

after(() => {
  tlsCluster?.stop();
  certCluster?.stop();
});

let counter = 0;
function init(url: string, env: Record<string, string> = {}) {
  counter++;
  const home = join(work, `home-${counter}`);
  mkdirSync(home, { recursive: true });
  return runCli(['init', '--dir', join(work, `init-${counter}`), '--role-prefix', `tls${counter}`, '--tables', 'public.notes', '--apply'], {
    cwd: work,
    env: { HOME: home, CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE, ...env },
    timeoutMs: 30_000,
  });
}
const configOf = (n: number) => JSON.parse(readFileSync(join(work, `init-${n}`, 'config.json'), 'utf8'));
const realUrl = (host: string, query: string) => `postgres://${APP_OWNER}:${APP_OWNER_PASSWORD}@${host}:${tlsCluster.port}/app?${query}`;

async function handshake(cert: { cert: string; key: string }, query: string): Promise<{ result: Awaited<ReturnType<typeof init>>; fake: FakePostgres }> {
  const fake = new FakePostgres('scram', { password: PASSWORD, tls: cert });
  const port = await fake.start();
  try {
    const result = await init(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app?${query}`);
    return { result, fake };
  } finally {
    await fake.stop();
  }
}

const ca = () => `sslrootcert=${encodeURIComponent(certs.ca)}`;

test('verify-ca: an expired certificate whose name is also wrong is refused', async () => {
  const { result, fake } = await handshake(certs.expired, `sslmode=verify-ca&${ca()}`);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(!fake.events.includes('startup'), `Chopmark went on over an expired certificate: ${fake.events.join(' | ')}`);
  assert.match(unwrapped(result.stderr), /has expired/);
});

test('verify-ca: a certificate from an issuer Chopmark does not trust, whose name is also wrong, is refused', async () => {
  const { result, fake } = await handshake(certs.untrusted, `sslmode=verify-ca&${ca()}`);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.ok(!fake.events.includes('startup'), fake.events.join(' | '));
  assert.match(unwrapped(result.stderr), /not issued by a certificate authority Chopmark trusts/);
});

test('verify-ca: a trusted, valid certificate with a wrong name is accepted under verify-ca and refused under verify-full', async () => {
  const chainOnly = await handshake(certs.server, `sslmode=verify-ca&${ca()}`);
  assert.ok(chainOnly.fake.events.includes('startup'), `verify-ca refused it: ${chainOnly.result.stderr}`);
  const full = await handshake(certs.server, `sslmode=verify-full&${ca()}`);
  assert.equal(full.result.code, 1);
  assert.ok(!full.fake.events.includes('startup'), full.fake.events.join(' | '));
  assert.match(unwrapped(full.result.stderr), /is not valid for the host name 127\.0\.0\.1/);
});

test('sslsni: the server name is sent by default and not with sslsni=0', async () => {
  for (const [query, expected] of [['', 'tls servername localhost'], ['&sslsni=0', 'tls servername none']] as const) {
    const fake = new FakePostgres('scram', { password: PASSWORD, tls: certs.server });
    const port = await fake.start();
    try {
      await init(`postgres://owner:${PASSWORD}@localhost:${port}/app?sslmode=verify-full&${ca()}${query}`);
      assert.ok(fake.events.includes(expected), `sslsni${query || ' (default)'}: ${fake.events.join(' | ')}`);
    } finally {
      await fake.stop();
    }
  }
  // And the roles' connection strings keep it.
  const result = await init(realUrl('localhost', `sslmode=verify-full&${ca()}&sslsni=0`));
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(configOf(counter).writerUrl, /sslsni=0/);
});

test('root.crt: without sslrootcert, ~/.postgresql/root.crt is the trusted root, as PostgreSQL\'s own client uses it', async () => {
  const home = join(work, `home-${counter + 1}`);
  mkdirSync(join(home, '.postgresql'), { recursive: true });
  copyFileSync(certs.ca, join(home, '.postgresql', 'root.crt'));
  const result = await init(realUrl('localhost', 'sslmode=verify-full'));
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.ok(configOf(counter).writerUrl.includes(`sslrootcert=${encodeURIComponent(join(home, '.postgresql', 'root.crt'))}`), configOf(counter).writerUrl);
  // With a root file present, require checks the issuer, as verify-ca does.
  const other = join(work, `home-${counter + 1}`);
  mkdirSync(join(other, '.postgresql'), { recursive: true });
  copyFileSync(certs.otherCa, join(other, '.postgresql', 'root.crt'));
  const refused = await init(realUrl('localhost', 'sslmode=require'));
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.match(unwrapped(refused.stderr), /not issued by a certificate authority Chopmark trusts/);
});

test('system roots: an error while loading them is reported, not ignored', async () => {
  const result = await init(realUrl('localhost', 'sslmode=verify-full'), { SSL_CERT_FILE: certs.ca, SSL_CERT_DIR: join(work, 'no-such-folder') });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /trusted certificate authorities/);
  assert.match(unwrapped(result.stderr), /no-such-folder/);
});

test('sslrootcert=system: the default mode is verify-full, and a weaker mode is refused (as in PostgreSQL 16)', async () => {
  const refused = await init(realUrl('localhost', 'sslrootcert=system&sslmode=require'), { SSL_CERT_FILE: certs.ca });
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.match(unwrapped(refused.stderr), /sslrootcert=system/);
  assert.match(unwrapped(refused.stderr), /verify-full/);
  assert.doesNotMatch(unwrapped(refused.stderr), /Could not connect/);
  const ok = await init(realUrl('localhost', 'sslrootcert=system'), { SSL_CERT_FILE: certs.ca });
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.match(configOf(counter).writerUrl, /sslmode=verify-full/);
});

test('connection parameters Chopmark does not honour exactly are refused; the ones it honours are accepted', async () => {
  for (const query of ['application_name=x', 'keepalives_idle=5', 'keepalives_interval=5', 'keepalives_count=3', 'tcp_user_timeout=1000', 'sslcompression=1', 'load_balance_hosts=random', 'client_encoding=LATIN1']) {
    const result = await init(`postgres://owner:${PASSWORD}@127.0.0.1:1/app?${query}`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), new RegExp(query.split('=')[0]!), `${query}: ${result.stderr}`);
    assert.doesNotMatch(unwrapped(result.stderr), /Could not connect/, `${query} was accepted and Chopmark tried to connect`);
  }
  const accepted = await init(realUrl('localhost', `sslmode=verify-full&${ca()}&keepalives=0&connect_timeout=7&client_encoding=UTF8&sslcompression=0&load_balance_hosts=disable`));
  assert.equal(accepted.code, 0, accepted.stdout + accepted.stderr);
  assert.match(configOf(counter).writerUrl, /keepalives=0/);
  assert.match(configOf(counter).writerUrl, /connect_timeout=7/);
});

test('owner login: a cleartext password goes to a real server over a verified certificate, and not over an unverified one', async () => {
  const verified = await init(realUrl('localhost', `sslmode=verify-full&${ca()}`));
  assert.equal(verified.code, 0, verified.stdout + verified.stderr);
  const unverified = await init(realUrl('localhost', 'sslmode=require'));
  assert.equal(unverified.code, 1, unverified.stdout + unverified.stderr);
  assert.match(unwrapped(unverified.stderr), /cleartext password/);
});
