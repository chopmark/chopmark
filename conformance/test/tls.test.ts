// Design section 15.2: encrypted connections to Postgres. The test makes a
// throwaway certificate authority and a server certificate for "localhost"
// with openssl, starts a throwaway Postgres with TLS on, and proves:
//   1. a good certificate connects, and every connection Chopmark makes is encrypted;
//   2. a wrong host name is refused, with a plain sentence;
//   3. an unknown issuer is refused, with a plain sentence;
//   4. a server that declines encryption is refused, with a plain sentence.
// And two consequences of the modes as Postgres documents them: verify-ca
// checks who issued the certificate but not the name; require with a root
// named checks the issuer too.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'before');
`;

let tlsCluster: Cluster;
let plainCluster: Cluster;
let certs: string;
let project: string;

function openssl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

/** A certificate authority, and optionally a server certificate it signs for DNS:localhost. */
function makeCertificates(dir: string): void {
  const ca = (name: string, subject: string) =>
    openssl([
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-days', '2', '-subj', subject,
      '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ]);
  ca('ca', '/CN=Chopmark test authority');
  ca('other-ca', '/CN=Some other authority');
  openssl(['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.csr'), '-subj', '/CN=localhost']);
  writeFileSync(join(dir, 'server.ext'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\n');
  openssl(['x509', '-req', '-in', join(dir, 'server.csr'), '-CA', join(dir, 'ca.crt'), '-CAkey', join(dir, 'ca.key'), '-CAcreateserial', '-out', join(dir, 'server.crt'), '-days', '2', '-extfile', join(dir, 'server.ext')]);
  chmodSync(join(dir, 'server.key'), 0o600);
}

before(async () => {
  plainCluster = await startCluster();
  certs = join(plainCluster.dir, 'certs');
  mkdirSync(certs);
  makeCertificates(certs);
  tlsCluster = await startCluster({ settings: ['ssl=on', `ssl_cert_file=${join(certs, 'server.crt')}`, `ssl_key_file=${join(certs, 'server.key')}`] });
  await createAppDatabase(tlsCluster, 'app', SCHEMA);
  await createAppDatabase(plainCluster, 'app', SCHEMA);
  project = join(tlsCluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  tlsCluster?.stop();
  plainCluster?.stop();
});

function url(cluster: Cluster, host: string, query: string): string {
  return `postgres://${APP_OWNER}:${APP_OWNER_PASSWORD}@${host}:${cluster.port}/app?${query}`;
}

function init(name: string, databaseUrl: string, port = 7420) {
  return runCli(
    ['init', '--dir', join(project, name), '--role-prefix', name.replaceAll('-', '_'), '--tables', 'public.notes', '--port', String(port), '--client', 'claude', '--client-config', join(project, `${name}.mcp.json`), '--apply'],
    { cwd: project, env: { CHOPMARK_DATABASE_URL: databaseUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
}

test('TLS 1: a certificate that names the host and chains to the given root connects, and every connection Chopmark makes is encrypted', async () => {
  const port = await freePort();
  const result = await init('good', url(tlsCluster, 'localhost', `sslmode=verify-full&sslrootcert=${join(certs, 'ca.crt')}`), port);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const config = JSON.parse(readFileSync(join(project, 'good', 'config.json'), 'utf8'));
  for (const role of [config.readerUrl, config.writerUrl]) {
    assert.match(role, /sslmode=verify-full/);
    assert.ok(role.includes(`sslrootcert=${encodeURIComponent(join(certs, 'ca.crt'))}`), role);
  }
  const server = await startServer({ cwd: project, dir: join(project, 'good'), port });
  const token = JSON.parse(readFileSync(join(project, 'good.mcp.json'), 'utf8')).mcpServers.chopmark.headers.Authorization.replace('Bearer ', '');
  const agent = await connectAgent(server.base, token);
  try {
    const read = await agent.call('read', { sql: 'SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()' });
    assert.deepEqual(read.rows, [['t', 'TLSv1.3']], 'the read connection is encrypted');
    const proposal = await agent.call('propose', { table: 'public.notes', reason: 'Edit over an encrypted connection.', operations: [{ key: { id: '1' }, set: { body: 'after' } }] });
    const browser = await Browser.unlocked(port, PASSPHRASE);
    assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    const db = await tlsCluster.connect('app');
    try {
      assert.equal((await db.query('SELECT body FROM notes WHERE id = 1')).rows[0].body, 'after');
    } finally {
      await db.end();
    }
  } finally {
    await agent.close();
    await server.stop();
  }
});

test('TLS 2: a certificate that does not name the host is refused with a plain sentence', async () => {
  const result = await init('wrong-name', url(tlsCluster, '127.0.0.1', `sslmode=verify-full&sslrootcert=${join(certs, 'ca.crt')}`));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /The certificate of the server at 127\.0\.0\.1:\d+ is not valid for the host name 127\.0\.0\.1\. Chopmark did not log in\./);
});

test('TLS 3: a certificate from an issuer Chopmark does not trust is refused with a plain sentence', async () => {
  const result = await init('unknown-issuer', url(tlsCluster, 'localhost', `sslmode=verify-full&sslrootcert=${join(certs, 'other-ca.crt')}`));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /The certificate of the server at localhost:\d+ was not issued by a certificate authority Chopmark trusts/);
});

test('TLS 4: a server that declines encryption is refused with a plain sentence', async () => {
  const result = await init('declined', url(plainCluster, 'localhost', 'sslmode=require'));
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(unwrapped(result.stderr), /The server at localhost:\d+ does not accept encrypted connections, and sslmode=require needs one\. Chopmark did not log in\./);
});

test('TLS modes: verify-ca checks the issuer but not the name; require with a root named checks the issuer', async () => {
  const chainOnly = await init('chain-only', url(tlsCluster, '127.0.0.1', `sslmode=verify-ca&sslrootcert=${join(certs, 'ca.crt')}`));
  assert.equal(chainOnly.code, 0, chainOnly.stdout + chainOnly.stderr);
  const requireWithRoot = await init('require-root', url(tlsCluster, 'localhost', `sslmode=require&sslrootcert=${join(certs, 'other-ca.crt')}`));
  assert.equal(requireWithRoot.code, 1, requireWithRoot.stdout + requireWithRoot.stderr);
  assert.match(unwrapped(requireWithRoot.stderr), /not issued by a certificate authority Chopmark trusts/);
});
