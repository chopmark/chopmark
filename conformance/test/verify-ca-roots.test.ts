// Design section 20, item 1 (sixth review, high): verify-ca checks the chain
// and not the host name, so the roots it trusts must be ones the person chose.
//   - verify-ca with no root certificate file (no sslrootcert, no
//     ~/.postgresql/root.crt) is refused before any connection is made, with a
//     sentence that says to name the file or use verify-full. It never falls
//     back to the operating system's authorities, which would accept any
//     publicly issued certificate for any name.
//   - With a root file (named by sslrootcert, or the per-user file), verify-ca,
//     and require upgraded by that file, trust only that file: a certificate
//     the operating system trusts is refused.
//
// The operating system's authorities are stood in for by SSL_CERT_FILE, which
// the system-roots loader reads: it holds the test authority A. The server's
// certificate chains to A and names localhost; it is reached at 127.0.0.1, so
// its name does not match the address.

import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { makeCertificates, type Certificates } from './helpers/certs.ts';
import { FakePostgres } from './helpers/fake-postgres.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const PASSWORD = 'owner-secret-for-verify-ca';

let work: string;
let certs: Certificates;
let systemRoots: Record<string, string>;

before(() => {
  work = mkdtempSync(join(tmpdir(), 'chopmark-test-'));
  mkdirSync(join(work, 'certs'));
  mkdirSync(join(work, 'no-certs'));
  certs = makeCertificates(join(work, 'certs'));
  // Authority A (certs.ca) is the only authority "the operating system" trusts.
  systemRoots = { SSL_CERT_FILE: certs.ca, SSL_CERT_DIR: join(work, 'no-certs') };
});

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

let counter = 0;
/** Runs init with a fresh HOME; `perUserRoot` becomes that HOME's .postgresql/root.crt. */
function init(url: string, perUserRoot?: string) {
  counter++;
  const home = join(work, `home-${counter}`);
  mkdirSync(home, { recursive: true });
  if (perUserRoot) {
    mkdirSync(join(home, '.postgresql'));
    copyFileSync(perUserRoot, join(home, '.postgresql', 'root.crt'));
  }
  return runCli(['init', '--dir', join(work, `init-${counter}`), '--role-prefix', `vca${counter}`, '--tables', 'public.notes', '--apply'], {
    cwd: work,
    env: { HOME: home, CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE, ...systemRoots },
    timeoutMs: 30_000,
  });
}

/** A fake server that presents a certificate chaining to authority A and asks for a cleartext password. */
async function against(host: string, query: string, perUserRoot?: string) {
  const fake = new FakePostgres('cleartext', { password: PASSWORD, tls: certs.server });
  const port = await fake.start();
  try {
    const result = await init(`postgres://owner:${PASSWORD}@${host}:${port}/app?${query}`, perUserRoot);
    return { result, fake };
  } finally {
    await fake.stop();
  }
}

const sentPassword = (fake: FakePostgres) => fake.events.some((e) => e.startsWith('password '));

test('verify-ca with no root certificate file is refused before any connection; the system\'s authorities are not used', async () => {
  // The stand-in works: under verify-full with no root file, the system's roots are
  // used, and authority A is among them (the certificate names localhost).
  const control = await against('localhost', 'sslmode=verify-full');
  assert.ok(control.fake.events.includes('startup'), `SSL_CERT_FILE did not stand in for the system's roots: ${control.result.stderr}`);

  const { result, fake } = await against('127.0.0.1', 'sslmode=verify-ca');
  assert.ok(!sentPassword(fake), `the password reached a server whose certificate chains to a system authority and names another host: ${fake.events.join(' | ')}`);
  assert.equal(fake.connections, 0, `Chopmark connected before refusing: ${fake.events.join(' | ')}`);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /sslmode=verify-ca needs a root certificate file/);
  assert.match(unwrapped(result.stderr), /sslrootcert=<file>/);
  assert.match(unwrapped(result.stderr), /sslmode=verify-full/);
});

for (const mode of ['verify-ca', 'require']) {
  test(`sslmode=${mode} with sslrootcert trusts only that file: a certificate the system trusts is refused`, async () => {
    // The file holds authority B; the server's certificate chains to A, which the system trusts.
    const { result, fake } = await against('127.0.0.1', `sslmode=${mode}&sslrootcert=${encodeURIComponent(certs.otherCa)}`);
    assert.ok(!sentPassword(fake), fake.events.join(' | '));
    assert.ok(!fake.events.includes('startup'), `Chopmark went on past the handshake: ${fake.events.join(' | ')}`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), /not issued by a certificate authority Chopmark trusts/);
  });
}

test('verify-ca with the per-user root file trusts only that file: a certificate the system trusts is refused', async () => {
  const { result, fake } = await against('127.0.0.1', 'sslmode=verify-ca', certs.otherCa);
  assert.ok(!sentPassword(fake), fake.events.join(' | '));
  assert.ok(!fake.events.includes('startup'), `Chopmark went on past the handshake: ${fake.events.join(' | ')}`);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /not issued by a certificate authority Chopmark trusts/);
});
