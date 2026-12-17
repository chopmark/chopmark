// Design section 18, finding 6: a password must never be printed, whatever
// the connection string looks like. Messages are built from the parsed fields
// that are not secret; the connection string itself is never printed, redacted
// or not. Each case below makes init fail (nothing listens on port 1, or the
// string is refused), and every byte init prints is searched for the password
// and for parts of it, as typed and as percent-encoded.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { startCluster, type Cluster } from './helpers/cluster.ts';
import { unwrapped } from './helpers/scenario.ts';

let cluster: Cluster;
let project: string;

before(async () => {
  cluster = await startCluster();
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(() => {
  cluster?.stop();
});

/** Parts of the password that must not appear, and how a string spells it. */
const SECRET = 'Zq7xWvKp';
const SECRET_TAIL = 'Pt9LmQr';

function encodedForms(text: string): string[] {
  const all = [...text].map((c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('');
  return [text, all, all.toLowerCase(), encodeURIComponent(text)];
}

const CASES: { name: string; url: string; secrets: string[] }[] = [
  { name: 'the password parameter\'s name percent-encoded (%70assword), the review\'s case', url: `postgresql://127.0.0.1:1/app?user=owner&%70assword=${SECRET}`, secrets: [SECRET] },
  { name: 'the password parameter\'s name partly encoded (pass%77ord)', url: `postgresql://127.0.0.1:1/app?user=owner&pass%77ord=${SECRET}`, secrets: [SECRET] },
  { name: 'the name and the value both encoded', url: `postgresql://127.0.0.1:1/app?user=owner&%70%61ssword=%${SECRET.charCodeAt(0).toString(16)}${SECRET.slice(1)}`, secrets: [SECRET, SECRET.slice(1)] },
  { name: 'the password in the address', url: `postgresql://owner:${SECRET}@127.0.0.1:1/app`, secrets: [SECRET] },
  { name: 'the password as a plain parameter', url: `postgresql://127.0.0.1:1/app?user=owner&password=${SECRET}`, secrets: [SECRET] },
  { name: 'a password holding an unencoded / in the address', url: `postgresql://owner:${SECRET}/${SECRET_TAIL}@127.0.0.1:1/app`, secrets: [SECRET, SECRET_TAIL] },
  { name: 'a password holding an unencoded ? in the address', url: `postgresql://owner:${SECRET}?${SECRET_TAIL}@127.0.0.1:1/app`, secrets: [SECRET, SECRET_TAIL] },
  { name: 'a password parameter holding an unencoded & and =', url: `postgresql://127.0.0.1:1/app?user=owner&password=${SECRET}&${SECRET_TAIL}=x`, secrets: [SECRET, SECRET_TAIL] },
  { name: 'a password parameter followed by a parameter Chopmark refuses', url: `postgresql://127.0.0.1:1/app?user=owner&password=${SECRET}&application_name=x`, secrets: [SECRET] },
  { name: 'a password parameter given twice', url: `postgresql://127.0.0.1:1/app?user=owner&password=${SECRET}&password=${SECRET_TAIL}`, secrets: [SECRET, SECRET_TAIL] },
  { name: 'a password and a malformed port', url: `postgresql://owner:${SECRET}@127.0.0.1:${SECRET_TAIL}/app`, secrets: [SECRET] },
];

for (const c of CASES) {
  test(`secrets: ${c.name}: init fails and prints no part of the password`, async () => {
    const result = await runCli(['init', '--dir', join(project, 'never'), '--tables', 'public.t', '--apply'], {
      cwd: project,
      env: { CHOPMARK_DATABASE_URL: c.url, CHOPMARK_PASSPHRASE: 'a passphrase long enough' },
    });
    assert.notEqual(result.code, 0);
    const printed = result.stdout + result.stderr;
    for (const secret of c.secrets) {
      for (const form of encodedForms(secret)) {
        assert.ok(!printed.includes(form), `init printed ${JSON.stringify(form)}:\n${printed}`);
      }
    }
  });
}

test('secrets: a failed connection still says where it tried, from the parsed fields', async () => {
  const result = await runCli(['init', '--dir', join(project, 'never'), '--tables', 'public.t', '--apply'], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: `postgresql://127.0.0.1:1/app?user=owner&%70assword=${SECRET}`, CHOPMARK_PASSPHRASE: 'a passphrase long enough' },
  });
  assert.equal(result.code, 1);
  assert.match(unwrapped(result.stderr), /chopmark: Could not connect to app on 127\.0\.0\.1:1 as owner\. /);
});
