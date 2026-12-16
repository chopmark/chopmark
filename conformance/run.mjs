// The conformance suite's runner. It runs every test file in test/ with
// Node's built-in test runner (Node 22.18 or later runs the TypeScript files
// directly), then checks that nothing was left behind: no throwaway Postgres
// cluster, no temporary directory, no Postgres or Chopmark process started
// from one. Leftovers are stopped, removed, and reported as a failure.
//
//   node conformance/run.mjs                 every file, against target/release/chopmark
//   node conformance/run.mjs stale lost      only files whose names contain these words
//   CHOPMARK_TEST_COMMAND="node prototype/dist/cli.js" node conformance/run.mjs

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PG_BIN = process.env.CHOPMARK_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin';
const PREFIX = 'chopmark-test-';
const testDir = join(HERE, 'test');
const only = process.argv.slice(2);
const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.ts'))
  .filter((name) => only.length === 0 || only.some((o) => name.includes(o)))
  .sort()
  .map((name) => join(testDir, name));

const custom = process.env.CHOPMARK_TEST_COMMAND?.trim();
if (!custom) {
  const binary = join(ROOT, 'target', 'release', 'chopmark');
  if (!existsSync(binary)) {
    console.error(`No binary at ${binary}. Build it with "cargo build --release", or set CHOPMARK_TEST_COMMAND.`);
    process.exit(1);
  }
}
console.error(`Testing: ${custom || join(ROOT, 'target', 'release', 'chopmark')}`);

function leftoverDirs() {
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(PREFIX))
    .map((name) => join(tmpdir(), name));
}

/** Processes whose command line names a throwaway cluster's directory: Postgres, or Chopmark serving from one. */
function leftoverProcesses() {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes(`/${PREFIX}`) && !line.includes(' ps -axo'))
    .map((line) => ({ pid: Number(line.split(/\s+/)[0]), command: line.slice(line.indexOf(' ') + 1) }));
}

const before = new Set(leftoverDirs());
if (before.size > 0) {
  console.error(`Note: ${before.size} directories named ${PREFIX}* existed before the tests; they are not counted.`);
}
const processesBefore = new Set(leftoverProcesses().map((p) => p.pid));

const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=6', '--test-timeout=180000', ...files], {
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 64 * 1024 * 1024,
});
const output = result.stdout.toString();
// A pipe is written in the background, and process.exit() does not wait for it: without
// this, everything after the first 64 or 128 KiB of the report is lost when the output
// goes to a pipe, as it does in CI, and a failure cannot be read.
process.stdout._handle?.setBlocking?.(true);
process.stderr._handle?.setBlocking?.(true);
process.stdout.write(output);
const notOk = (output.match(/^\s*not ok /gm) ?? []).length;
const cancelled = Number(/^# cancelled (\d+)/m.exec(output)?.[1] ?? '0');
const failed = result.status !== 0 || notOk > 0 || cancelled > 0;

let left = 0;
for (const dir of leftoverDirs()) {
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
let stray = 0;
for (const p of leftoverProcesses()) {
  if (processesBefore.has(p.pid)) continue;
  stray++;
  console.error(`Leftover process ${p.pid}: ${p.command}; stopping it.`);
  try {
    process.kill(p.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
if (left > 0 || stray > 0) {
  console.error(`FAIL: ${left} throwaway cluster directories and ${stray} processes were left behind.`);
  process.exit(1);
}
console.log('Cleanup check: no throwaway clusters, temporary directories or processes left behind.');
if (failed) {
  console.error(`FAIL: ${notOk} failed and ${cancelled} cancelled (test runner exit status ${result.status}).`);
  process.exit(1);
}
process.exit(0);
