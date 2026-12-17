// Design section 22.1: which local address is used, and the login.
//   - "localhost", and an empty host, mean 127.0.0.1 and nothing else. The system
//     resolver is not asked, and ::1 is never tried unless the person writes it.
//   - When nothing answers at 127.0.0.1, the message says so and says to write ::1
//     if Postgres listens only there.
//   - A literal address is used as written.
//   - A server that asks for fewer than 4096 SCRAM iterations is refused before
//     any proof is sent.
// A fake server records every connection it accepts and what the client sent.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { TEMP_PREFIX } from './helpers/cluster.ts';
import { FakePostgres, type FakeBehaviour, type FakeOptions } from './helpers/fake-postgres.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const PASSWORD = 'owner-secret-for-the-fake';
let work: string;

before(() => {
  work = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
});

after(() => {
  rmSync(work, { recursive: true, force: true });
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
  const dir = join(work, `init-${counter}`);
  mkdirSync(dir);
  return runCli(['init', '--dir', join(dir, '.chopmark'), '--tables', 'public.t', '--apply'], {
    cwd: dir,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
    timeoutMs: 30_000,
  });
}

for (const [what, url] of [
  ['the name localhost', (port: number) => `postgres://owner:${PASSWORD}@localhost:${port}/app`],
  ['the name LOCALHOST, in capitals', (port: number) => `postgres://owner:${PASSWORD}@LOCALHOST:${port}/app`],
  ['an empty host', (port: number) => `postgres://owner:${PASSWORD}@/app?port=${port}`],
] as const) {
  test(`local address: ${what} means 127.0.0.1 only; a server listening only on ::1 gets no connection, and the message says to write ::1`, async () => {
    await withFake('scram', { host: '::1', password: PASSWORD }, async (fake, port) => {
      const result = await initAgainst(url(port));
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.equal(fake.connections, 0, `Chopmark connected to ::1 although the host was not written as ::1: ${fake.events.join(' | ')}`);
      assert.match(unwrapped(result.stderr), new RegExp(`[Nn]othing answers at 127\\.0\\.0\\.1:${port}`));
      assert.match(unwrapped(result.stderr), /\[::1\]/);
    });
  });
}

test('local address: ::1 written as the host is used as written', async () => {
  await withFake('scram', { host: '::1', password: PASSWORD }, async (fake, port) => {
    await initAgainst(`postgres://owner:${PASSWORD}@[::1]:${port}/app`);
    assert.ok(fake.connections > 0, 'Chopmark did not connect to the address it was given');
    assert.ok(fake.events.includes('sasl response'), `the login did not go on: ${fake.events.join(' | ')}`);
  });
});

test('login: a server that asks for fewer than 4096 SCRAM iterations is refused before any proof is sent', async () => {
  await withFake('scram', { password: PASSWORD, iterations: 4095 }, async (fake, port) => {
    const result = await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.ok(fake.events.includes('sasl initial'), `the login did not start: ${fake.events.join(' | ')}`);
    assert.ok(!fake.events.includes('sasl response'), `Chopmark sent a proof to a server that asked for 4095 iterations: ${fake.events.join(' | ')}`);
    assert.match(unwrapped(result.stderr), /4095 iterations/);
    assert.match(unwrapped(result.stderr), /4096/);
  });
});

test('login: a server that asks for 4096 SCRAM iterations gets the proof', async () => {
  await withFake('scram', { password: PASSWORD, iterations: 4096 }, async (fake, port) => {
    await initAgainst(`postgres://owner:${PASSWORD}@127.0.0.1:${port}/app`);
    assert.ok(fake.events.includes('sasl response'), `Chopmark did not send its proof: ${fake.events.join(' | ')}`);
  });
});
