// MG-L-18 and MG-L-19 (TESTCASES.md), with the connection-string rules (A1): how Chopmark logs
// in and what it is allowed to connect to. Plan 7.2, row 17, and 7.8: SCRAM-SHA-256 only, the
// server's signature verified before anything else is sent; SCRAM-SHA-1, PLAIN, X.509, AWS and
// OIDC refused; an unencrypted connection only to this machine; another machine only over TLS
// with full verification.
//
// The login cases use the fake server (helpers/fake-mongo.ts) and need no real server: they
// run as soon as a build with MongoDB support exists. The TLS host-name case needs a real one.
//
// Bugs these catch: a login that skips or forges the last step and is taken as proof of the
// server; a downgrade to a weaker mechanism; a password sent where it can be read; a
// connection string that turns off verification; a remote server reached without TLS.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { makeCertificates } from '../helpers/certs.ts';
import { encode, i32, oid, str } from './helpers/bson.ts';
import { FakeMongo, type LoginFault } from './helpers/fake-mongo.ts';
import { OWNER, OWNER_PASSWORD, SKIP_WITHOUT_SERVER, startMongo } from './helpers/mongo-server.ts';
import { createCollections, ownerUrl, runInit } from './helpers/scenario.ts';

function project(): string {
  return mkdtempSync(join(tmpdir(), 'chopmark-test-mongo-project-'));
}

/** Commands that do anything once logged in (anything but the login and hello). */
const AFTER_LOGIN = (names: string[]) => names.filter((n) => !['hello', 'isMaster', 'ismaster', 'saslStart', 'saslContinue', 'buildInfo', 'endSessions'].includes(n));

test('MG-L-18 a server that does not prove it knows the password, or asks for a weaker login, is refused with nothing more sent', async () => {
  const faults: [LoginFault, RegExp][] = [
    ['wrong-signature', /signature|prove/i],
    ['no-signature', /signature|prove/i],
    ['few-iterations', /iteration/i],
    ['foreign-nonce', /nonce/i],
    ['sha1-only', /SCRAM-SHA-256/],
    ['plain-only', /SCRAM-SHA-256/],
  ];
  for (const [fault, says] of faults) {
    const fake = new FakeMongo({ user: OWNER, password: OWNER_PASSWORD, login: fault });
    const port = await fake.start();
    const dir = project();
    try {
      const result = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(port) });
      assert.notEqual(result.code, 0, fault);
      assert.match(result.stdout + result.stderr, says, fault);
      assert.ok(!(result.stdout + result.stderr).includes(OWNER_PASSWORD), `${fault}: the password is never printed`);
      assert.deepEqual(AFTER_LOGIN(fake.received.map((r) => r.command)), [], `${fault}: nothing sent after the login failed`);
      const mechanisms = fake.received.filter((r) => r.command === 'saslStart').map((r) => JSON.stringify(r.body.find((f) => f[0] === 'mechanism')?.[1]));
      assert.ok(mechanisms.every((m) => m.includes('SCRAM-SHA-256')), `${fault}: only SCRAM-SHA-256 was tried: ${mechanisms}`);
    } finally {
      await fake.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('A1 connection strings Chopmark would not honour exactly are refused before connecting', async () => {
  const fake = new FakeMongo({ user: OWNER, password: OWNER_PASSWORD });
  const port = await fake.start();
  const dir = project();
  try {
    const p = encodeURIComponent(OWNER_PASSWORD);
    for (const [url, says] of [
      [`mongodb+srv://${OWNER}:${p}@cluster.example.com/shop`, /mongodb\+srv/],
      [`mongodb://${OWNER}:${p}@127.0.0.1:${port},127.0.0.1:${port + 1}/shop?authSource=admin`, /one host|several hosts/i],
      [ownerUrl(port, { query: 'authSource=admin&authMechanism=SCRAM-SHA-1' }), /SCRAM-SHA-1/],
      [ownerUrl(port, { query: 'authSource=admin&authMechanism=PLAIN' }), /PLAIN/],
      [ownerUrl(port, { query: 'authSource=admin&authMechanism=MONGODB-X509' }), /X509/],
      [ownerUrl(port, { query: 'authSource=admin&tls=true&tlsAllowInvalidCertificates=true' }), /tlsAllowInvalidCertificates/],
      [ownerUrl(port, { query: 'authSource=admin&tls=true&tlsInsecure=true' }), /tlsInsecure/],
      [ownerUrl(port, { query: 'authSource=admin&tls=true&tlsAllowInvalidHostnames=true' }), /tlsAllowInvalidHostnames/],
      [ownerUrl(port, { query: 'authSource=admin&readPreference=secondary' }), /readPreference/],
    ] as [string, RegExp][]) {
      const before = fake.received.length;
      const result = await runInit(dir, { tables: ['shop.orders'], url });
      assert.notEqual(result.code, 0, url);
      assert.match(result.stdout + result.stderr, says, url);
      assert.match(result.stdout + result.stderr, /made no connection|before connecting|Nothing was changed/i, url);
      assert.equal(fake.received.length, before, `${url}: no connection made`);
      assert.ok(!(result.stdout + result.stderr).includes(OWNER_PASSWORD), 'no secret printed');
    }
  } finally {
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MG-L-19 another machine without TLS is refused before connecting, naming tls', async () => {
  const dir = project();
  try {
    const started = Date.now();
    const result = await runInit(dir, { tables: ['shop.orders'], url: `mongodb://${OWNER}:${encodeURIComponent(OWNER_PASSWORD)}@192.0.2.10:27017/shop?authSource=admin` });
    assert.notEqual(result.code, 0);
    assert.match(result.stdout + result.stderr, /tls/i);
    assert.ok(Date.now() - started < 5000, 'refused before trying to connect');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('TLS against a real server', { skip: SKIP_WITHOUT_SERVER }, () => {
  test('MG-L-19 TLS whose certificate does not name the host is refused; the right name passes', async () => {
    const certDir = mkdtempSync(join(tmpdir(), 'chopmark-test-mongo-certs-'));
    const certs = makeCertificates(certDir);
    const m = await startMongo({ tls: { cert: certs.server.cert, key: certs.server.key, ca: certs.ca } });
    const dir = project();
    try {
      const owner = await m.owner();
      await createCollections(owner, [{ name: 'orders', docs: [encode([['_id', oid('6566a1b2c3d4e5f601234567')], ['status', str('open')]])] }]);
      await owner.close();
      const ca = encodeURIComponent(certs.ca);
      // The certificate names DNS:localhost only; 127.0.0.1 is not that name.
      const wrong = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(m.port, { query: `authSource=admin&tls=true&tlsCAFile=${ca}` }) });
      assert.notEqual(wrong.code, 0);
      assert.match(wrong.stdout + wrong.stderr, /certificate|name/i);
      const untrusted = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(m.port, { host: 'localhost', query: `authSource=admin&tls=true&tlsCAFile=${encodeURIComponent(certs.otherCa)}` }) });
      assert.notEqual(untrusted.code, 0, 'a certificate from an authority not given is refused');
      const right = await runInit(dir, { tables: ['shop.orders'], url: ownerUrl(m.port, { host: 'localhost', query: `authSource=admin&tls=true&tlsCAFile=${ca}` }) });
      assert.equal(right.code, 0, right.stdout + right.stderr);
    } finally {
      await m.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(certDir, { recursive: true, force: true });
    }
  });
});
