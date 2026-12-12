// Runs the compiled test files with Node's test runner, then checks that no
// throwaway Postgres cluster or temporary directory was left behind. Leftovers
// are stopped, removed, and reported as a failure.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PG_BIN = process.env.CHOPMARK_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin';
const PREFIX = 'chopmark-test-';
const testDir = join('build-test', 'test');
const only = process.argv.slice(2);
const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .filter((name) => only.length === 0 || only.some((o) => name.includes(o)))
  .sort()
  .map((name) => join(testDir, name));

function leftovers() {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(PREFIX))
    .map((name) => join(tmpdir(), name));
}

const before = new Set(leftovers());
if (before.size > 0) {
  console.error(`Note: ${before.size} directories named ${PREFIX}* existed before the tests; they are not counted.`);
}

const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=6', '--test-timeout=180000', ...files], {
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 64 * 1024 * 1024,
});
const output = result.stdout.toString();
process.stdout.write(output);
const notOk = (output.match(/^\s*not ok /gm) ?? []).length;
const cancelled = Number(/^# cancelled (\d+)/m.exec(output)?.[1] ?? '0');
const failed = result.status !== 0 || notOk > 0 || cancelled > 0;

let left = 0;
for (const dir of leftovers()) {
  if (before.has(dir)) continue;
  left++;
  const data = join(dir, 'data');
  if (existsSync(join(data, 'postmaster.pid'))) {
    const pid = readFileSync(join(data, 'postmaster.pid'), 'utf8').split('\n')[0];
    console.error(`Leftover Postgres (pid ${pid}) in ${dir}; stopping it.`);
    spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop'], { stdio: 'ignore' });
  }
  console.error(`Leftover temporary directory ${dir}; removing it.`);
  rmSync(dir, { recursive: true, force: true });
}
if (left > 0) {
  console.error(`FAIL: ${left} throwaway cluster directories were left behind.`);
  process.exit(1);
}
console.log('Cleanup check: no throwaway clusters or temporary directories left behind.');
if (failed) {
  console.error(`FAIL: ${notOk} failed and ${cancelled} cancelled (test runner exit status ${result.status}).`);
  process.exit(1);
}
process.exit(0);
