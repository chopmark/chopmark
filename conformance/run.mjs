// The conformance suite's runner. It runs every test file in test/ with
// Node's built-in test runner (Node 22.18 or later runs the TypeScript files
// directly), then checks that nothing was left behind: no throwaway Postgres
// cluster, no temporary directory, no Postgres or Chopmark process started
// from one. Leftovers are stopped, removed, and reported as a failure.
//
//   node conformance/run.mjs                 every file, against target/release/chopmark
//   node conformance/run.mjs stale lost      only files whose names contain these words
//   CHOPMARK_TEST_COMMAND="node prototype/dist/cli.js" node conformance/run.mjs
//   CHOPMARK_TEST_ENGINE=mysql node conformance/run.mjs    the MySQL files instead
//
// CHOPMARK_TEST_ENGINE picks the engine whose files run (plan step R10): postgres (the
// default) runs test/*.test.ts, exactly as before. mysql hands the run to
// test/mysql/run-mysql.mjs, the MySQL files' own runner (three files at a time, a longer test
// timeout, and a cleanup of only the servers its run log lists), with the same arguments and
// environment; mongodb does the same with test/mongodb/run-mongodb.mjs when that runner exists,
// and else runs test/mongodb/*.test.ts as this runner runs the Postgres files. all runs the
// three in turn, each as its own run.
//
// CHOPMARK_TEST_LEAVE_OUT, whole file names separated by commas, leaves those files out of
// this runner's run, and the runner says so. Only the refactor proof sets it, for the test files
// written after its baseline (AFTER_BASELINE in tools/prove-refactor.mjs), and only together with
// its capture variable, CHOPMARK_TEST_CAPTURE; alone it is refused and nothing runs. Unset,
// nothing is left out.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PG_BIN = process.env.CHOPMARK_TEST_PG_BIN ?? '/opt/homebrew/opt/postgresql@16/bin';
const PREFIX = 'chopmark-test-';
const ENGINES = ['postgres', 'mysql', 'mongodb'];
const engine = process.env.CHOPMARK_TEST_ENGINE?.trim() || 'postgres';
if (engine !== 'all' && !ENGINES.includes(engine)) {
  console.error(`CHOPMARK_TEST_ENGINE must be postgres, mysql, mongodb or all, not ${JSON.stringify(engine)}.`);
  process.exit(2);
}
/** Runs `script` with this run's arguments, and ends with its exit status. */
function handOver(script, env) {
  const run = spawnSync(process.execPath, [script, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, ...env } });
  process.exit(run.status ?? 1);
}
if (engine === 'all') {
  let worst = 0;
  for (const one of ENGINES) {
    console.error(`Engine: ${one}`);
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, CHOPMARK_TEST_ENGINE: one } });
    worst = Math.max(worst, run.status ?? 1);
  }
  process.exit(worst);
}
if (engine === 'mysql') handOver(join(HERE, 'test', 'mysql', 'run-mysql.mjs'));
if (engine === 'mongodb' && existsSync(join(HERE, 'test', 'mongodb', 'run-mongodb.mjs'))) handOver(join(HERE, 'test', 'mongodb', 'run-mongodb.mjs'));
// The leave-out list is the refactor proof's alone (ruling B10): taken only with the proof's
// capture variable, so an ordinary run never leaves a file out and still says it passed.
if ((process.env.CHOPMARK_TEST_LEAVE_OUT ?? '').trim() !== '' && (process.env.CHOPMARK_TEST_CAPTURE ?? '').trim() === '') {
  console.error('CHOPMARK_TEST_LEAVE_OUT is set without CHOPMARK_TEST_CAPTURE, so nothing was run. Only the refactor proof leaves test files out, and it sets both; unset CHOPMARK_TEST_LEAVE_OUT for an ordinary run.');
  process.exit(2);
}
const testDir = engine === 'mongodb' ? join(HERE, 'test', 'mongodb') : join(HERE, 'test');
if (!existsSync(testDir)) {
  console.error(`No test files for ${engine} in ${testDir}; nothing to run.`);
  process.exit(0);
}
const only = process.argv.slice(2);
const leaveOut = (process.env.CHOPMARK_TEST_LEAVE_OUT ?? '').split(',').map((n) => n.trim()).filter(Boolean);
const selected = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.ts'))
  .filter((name) => only.length === 0 || only.some((o) => name.includes(o)))
  .sort();
const leftOut = selected.filter((name) => leaveOut.includes(name));
if (leftOut.length > 0) console.error(`Left out (CHOPMARK_TEST_LEAVE_OUT): ${leftOut.join(', ')}.`);
const files = selected.filter((name) => !leaveOut.includes(name)).map((name) => join(testDir, name));
// No file to run: node --test given no file would look for tests itself, everywhere under
// the current folder, so the runner stops here. A filter that matches no file is a mistake;
// another engine's folder may hold no test file yet.
if (files.length === 0) {
  if (only.length > 0) {
    console.error(`No test file in ${testDir} matches ${only.map((o) => JSON.stringify(o)).join(', ')}; nothing was run.`);
    process.exit(1);
  }
  console.error(`No test files for ${engine} in ${testDir}; nothing to run.`);
  process.exit(0);
}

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

/**
 * Processes whose command line names one of `dirs`, this run's throwaway directories: Postgres,
 * or Chopmark serving from one. Another suite's processes are never among them.
 */
function leftoverProcesses(dirs) {
  const names = dirs.flatMap((d) => [d, `/private${d}`]);
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => names.some((d) => line.includes(d)) && !line.includes(' ps -axo'))
    .map((line) => ({ pid: Number(line.split(/\s+/)[0]), command: line.slice(line.indexOf(' ') + 1) }));
}

const before = new Set(leftoverDirs());
if (before.size > 0) {
  console.error(`Note: ${before.size} directories named ${PREFIX}* existed before the tests; they are not counted.`);
}
// Every throwaway directory this run's test files make is written to the run's log
// (conformance/run-log.mjs); the cleanup below touches only those, and the processes that
// name them, never another suite's (audit R1: the runner hazards).
const runLogDir = mkdtempSync(join(tmpdir(), 'chopmark-runlog-'));
const runLog = join(runLogDir, 'dirs.log');
writeFileSync(runLog, '');

const result = spawnSync(process.execPath, ['--test', '--import', pathToFileURL(join(HERE, 'run-log.mjs')).href, '--test-reporter=tap', '--test-concurrency=6', '--test-timeout=180000', ...files], {
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env, CHOPMARK_TEST_RUN_LOG: runLog },
});
const ours = [...new Set(readFileSync(runLog, 'utf8').split('\n').filter(Boolean))];
rmSync(runLogDir, { recursive: true, force: true });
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
for (const dir of ours.filter((d) => existsSync(d))) {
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
for (const p of leftoverProcesses(ours)) {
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
