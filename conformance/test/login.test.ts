// Design section 15.1, findings 5 and 9: how Chopmark logs in and reads
// replies, against a fake server that misbehaves on purpose.
//   - A server that skips SCRAM's final proof has not shown it knows the
//     password; the login must fail before anything else is sent.
//   - A server that switches to a cleartext password in the middle of SCRAM
//     must not receive the password.
//   - A connection string that demands something Chopmark cannot do is refused.
//   - A message header claiming a huge length is refused at once, without
//     waiting for (or keeping) the data.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import { FakePostgres } from './helpers/fake-postgres.ts';
import { unwrapped } from './helpers/scenario.ts';

const PASSWORD = 'owner-secret-never-in-clear';
let work: string;

before(() => {
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
});

after(() => {
  rmSync(work, { recursive: true, force: true });
});

async function initAgainst(url: string, name: string): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  const result = await runCli(['init', '--dir', join(work, name), '--tables', 'public.t', '--apply'], {
    cwd: work,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: 'a passphrase long enough' },
    timeoutMs: 60_000,
  });
  return { ...result, ms: Date.now() - started };
}

test('login: a server that says the SCRAM login succeeded without its final proof is refused before any query is sent', async () => {
  const fake = new FakePostgres('ok-without-final');
  const port = await fake.start();
  try {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`, 'no-final');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.includes('sasl response'), `the exchange reached the client's proof: ${fake.events.join(', ')}`);
    assert.ok(!fake.events.some((e) => e.startsWith('query ')), `the client sent a query to a server that never proved itself: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /did not prove|without proving/);
  } finally {
    await fake.stop();
  }
});

test('login: a server that switches to a cleartext password in the middle of SCRAM never receives the password', async () => {
  const fake = new FakePostgres('switch-to-cleartext');
  const port = await fake.start();
  try {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`, 'switch');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.includes('sasl initial'));
    assert.ok(!fake.events.some((e) => e.includes(PASSWORD)), `the password reached the server in clear: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /changed the login method|switched/);
  } finally {
    await fake.stop();
  }
});

test('login: a connection string that demands what Chopmark cannot do is refused, not ignored', async () => {
  for (const [query, reason] of [
    ['channel_binding=require', /channel_binding=require/],
    ['sslcert=/tmp/client.crt', /sslcert/],
    ['require_auth=scram-sha-256', /require_auth/],
    ['sslmode=allow', /sslmode=allow/],
    // Slice 6 (design section 18, finding 6): a value Postgres does not know is not shown back.
    ['sslmode=sometimes', /sets sslmode to a value that is not a mode Postgres knows/],
  ] as const) {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:1/app?${query}`, `demand-${query.split('=')[0]}`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(unwrapped(result.stderr), reason, `${query}: ${result.stderr}`);
    assert.doesNotMatch(unwrapped(result.stderr), /Could not connect/, `${query} was refused before connecting`);
  }
});

test('frames: a reply whose header claims 1 GiB is refused at once; Chopmark neither waits for it nor reads it', async () => {
  // A real SCRAM login first: since slice 4 a server that asks for no password is refused before any query.
  const fake = new FakePostgres('huge-frame', { password: PASSWORD });
  const port = await fake.start();
  try {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`, 'huge');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(result.ms < 8000, `init took ${result.ms} ms: it waited for the data instead of refusing the header`);
    assert.match(unwrapped(result.stderr), /1073741824 bytes/);
    assert.ok(fake.events.includes('closed'), 'Chopmark closed the connection');
    assert.ok(fake.hugeBytesSent < 16 * 1024 * 1024, `Chopmark read ${fake.hugeBytesSent} bytes of the huge message before closing`);
  } finally {
    await fake.stop();
  }
});
