// Runs the MySQL conformance files (conformance/test/mysql/*.test.ts) with Node's test
// runner, at most three at a time (each starts its own mysqld: disk and memory), then checks
// that nothing was left behind: no directory this run made, and no process (mysqld, chopmark)
// that names one. Leftovers are stopped, removed and reported as a failure.
//
// Only what this run made is looked at. Every directory the MySQL helpers make is written to
// a log file named for this run (CHOPMARK_TEST_MYSQL_RUN_LOG); the check reads that log, and
// a process counts only when its command line names one of those directories. Another
// suite's processes and directories (the Postgres suite uses the same chopmark-test- prefix,
// and other runs may be going on at the same time) are never touched.
//
// Until conformance/run.mjs takes CHOPMARK_TEST_ENGINE=mysql (refactor step R10), this is how
// the folder is run:
//
//   node conformance/test/mysql/run-mysql.mjs                    every file
//   node conformance/test/mysql/run-mysql.mjs stale lost         files whose names contain these words
//
// Environment:
//   CHOPMARK_TEST_COMMAND                 the chopmark build under test (one with MySQL support)
//   CHOPMARK_TEST_POSTGRES_ONLY_COMMAND   a build without it, for MY-INIT-06 (skipped when unset)
//   CHOPMARK_TEST_EARLIER_COMMAND         the 0.3.0 release binary, for MY-INIT-05 (skipped when unset)
//   CHOPMARK_TEST_SCRATCH                 where throwaway directories go (default: the system's temporary folder)
//   CHOPMARK_TEST_MYSQLD                  the mysqld binary (default /opt/homebrew/bin/mysqld)
//   CHOPMARK_TEST_MYSQL_CONCURRENCY       files run at once (default 3)
//
// While the files run, the runner prints a line on stderr as each test ends (ok or not ok, the
// file, the test, how long it took), and every minute names each test that has run for more than
// a minute without ending, and each file that has been in a hook that long, as ../../run.mjs does
// (ruling R10 of the owner's decisions, 21 December 2026: a hang names its test). The lines come
// from ../../run-log.mjs, loaded into every test file's process. A run stopped from outside (a CI
// job's time limit, Ctrl+C) says what was still running. Node's own report, on stdout, is printed
// whole once the files are done, as before, so its lines are never cut by a progress line.

import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const base = process.env.CHOPMARK_TEST_SCRATCH?.trim() || tmpdir();
const only = process.argv.slice(2);
const files = readdirSync(HERE)
  .filter((name) => name.endsWith('.test.ts'))
  .filter((name) => only.length === 0 || only.some((o) => name.includes(o)))
  .sort()
  .map((name) => join(HERE, name));

const custom = process.env.CHOPMARK_TEST_COMMAND?.trim();
if (!custom && !existsSync(join(ROOT, 'target', 'release', 'chopmark'))) {
  console.error('No binary at target/release/chopmark. Build one with MySQL support, or set CHOPMARK_TEST_COMMAND.');
  process.exit(1);
}
console.error(`Testing: ${custom || join(ROOT, 'target', 'release', 'chopmark')}; throwaway directories in ${base}`);

const logDir = mkdtempSync(join(tmpdir(), 'chopmark-mysql-run-log-'));
const runLog = join(logDir, 'dirs.txt');
writeFileSync(runLog, '');

// Each test file's process writes its progress here (../../run-log.mjs).
const progressLog = join(logDir, 'progress.log');
writeFileSync(progressLog, '');

process.stdout._handle?.setBlocking?.(true);
process.stderr._handle?.setBlocking?.(true);

/** What the test files said they are doing, read from the progress log as it grows (as ../../run.mjs reads it). */
const STALL_MS = 60_000;
const startedAt = Date.now();
const clock = () => `[${String(Math.round((Date.now() - startedAt) / 1000)).padStart(5)} s]`;
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const progress = new Map(); // file -> { since, running: Map(test -> since), ended, warned }
let readAt = 0;
let partial = '';
function readProgress() {
  let fd;
  try {
    fd = openSync(progressLog, 'r');
    const size = fstatSync(fd).size;
    if (size <= readAt) return;
    const buffer = Buffer.alloc(size - readAt);
    readSync(fd, buffer, 0, buffer.length, readAt);
    readAt = size;
    partial += buffer.toString('utf8');
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const lines = partial.split('\n');
  partial = lines.pop() ?? '';
  for (const line of lines) {
    const [event, file, name, result, ms] = line.split('\t');
    if (!file) continue;
    if (!progress.has(file)) progress.set(file, { since: Date.now(), running: new Map(), ended: 0, warned: 0 });
    const f = progress.get(file);
    if (event === 'start') {
      f.running.set(name, Date.now());
    } else if (event === 'end') {
      f.running.delete(name);
      f.ended++;
      f.since = Date.now();
      f.warned = 0;
      console.error(`${clock()} ${result === 'not ok' ? 'not ok' : 'ok    '} ${file} - ${name} (${seconds(Number(ms))})`);
    } else if (event === 'exit') {
      if (f.running.size > 0) for (const test of f.running.keys()) console.error(`${clock()} ended  ${file} - its process ended while "${test}" ran`);
      if (f.ended === 0 && name !== '0') console.error(`${clock()} ended  ${file} - no test ran to its end (exit ${name}): a hook failed, or the file stopped`);
      progress.delete(file);
    }
  }
}
/** Names each test running for more than STALL_MS, and each file in a hook that long; again each STALL_MS. */
function reportStalls() {
  const now = Date.now();
  for (const [file, f] of progress) {
    if (f.running.size > 0) {
      for (const [test, since] of f.running) {
        const at = Math.floor((now - since) / STALL_MS);
        if (at >= 1 && at > (f.warned ?? 0)) console.error(`${clock()} still running after ${seconds(now - since)}: ${file} - ${test}`);
      }
      f.warned = Math.max(...[...f.running.values()].map((since) => Math.floor((now - since) / STALL_MS)));
    } else {
      const at = Math.floor((now - f.since) / STALL_MS);
      if (at >= 1 && at > f.warned) {
        console.error(`${clock()} still running after ${seconds(now - f.since)} with no test running: ${file} (in a before or after hook, or between tests)`);
        f.warned = at;
      }
    }
  }
}
/** What is still running: said at the end, or when the run is stopped from outside. */
function stillRunning() {
  const lines = [];
  for (const [file, f] of progress) {
    if (f.running.size === 0) lines.push(`  ${file} (no test running: in a hook, or between tests)`);
    for (const [test, since] of f.running) lines.push(`  ${file} - ${test} (for ${seconds(Date.now() - since)})`);
  }
  return lines;
}
const poll = setInterval(() => {
  readProgress();
  reportStalls();
}, 1000);

const child = spawn(
  process.execPath,
  ['--test', '--import', pathToFileURL(join(ROOT, 'conformance', 'run-log.mjs')).href, '--test-reporter=tap', `--test-concurrency=${process.env.CHOPMARK_TEST_MYSQL_CONCURRENCY?.trim() || '3'}`, '--test-timeout=600000', ...files],
  {
    stdio: ['ignore', 'pipe', 'inherit'],
    // CHOPMARK_TEST_RUN_LOG stays unset: the MySQL helpers write their own run log (above).
    env: { ...process.env, CHOPMARK_TEST_RUN_LOG: '', CHOPMARK_TEST_SCRATCH: base, CHOPMARK_TEST_MYSQL_RUN_LOG: runLog, CHOPMARK_TEST_PROGRESS: progressLog },
  },
);
// Stopped from outside (a CI job's time limit, Ctrl+C): say what was running, then stop the tests.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    readProgress();
    const lines = stillRunning();
    console.error(`${clock()} The run was stopped (${signal}).${lines.length > 0 ? ' Still running:\n' + lines.join('\n') : ' No test was running.'}`);
    child.kill(signal);
  });
}
const chunks = [];
child.stdout.on('data', (d) => chunks.push(d));
const status = await new Promise((resolveStatus) => child.on('close', (code) => resolveStatus(code ?? 1)));
clearInterval(poll);
readProgress();
const neverEnded = stillRunning();
if (neverEnded.length > 0) console.error(`Started and never said they ended:\n${neverEnded.join('\n')}`);
const output = Buffer.concat(chunks).toString();
process.stdout.write(output);
const count = (name) => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(output)?.[1] ?? '0');
const failed = status !== 0 || count('fail') > 0 || count('cancelled') > 0;

const made = readFileSync(runLog, 'utf8')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.length > 0);
rmSync(logDir, { recursive: true, force: true });

/** Processes whose command line names a directory this run made. */
function ownProcesses() {
  const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  return (ps.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.includes(' ps -axo'))
    .map((line) => ({ pid: Number(line.split(/\s+/)[0]), command: line.slice(line.indexOf(' ') + 1) }))
    .filter((p) => p.pid !== process.pid && made.some((dir) => p.command.includes(`${dir}/`) || p.command.endsWith(dir)));
}

let left = 0;
for (const p of ownProcesses()) {
  left++;
  console.error(`Leftover process ${p.pid}: ${p.command}; stopping it.`);
  try {
    process.kill(p.pid, 'SIGKILL');
  } catch {
    // already gone
  }
}
for (const dir of made) {
  if (!existsSync(dir)) continue;
  left++;
  console.error(`Leftover directory ${dir}; removing it.`);
  rmSync(dir, { recursive: true, force: true });
}
console.log(`# summary: tests ${count('tests')}, pass ${count('pass')}, fail ${count('fail')}, skipped ${count('skipped')}, todo ${count('todo')}, cancelled ${count('cancelled')}; ${made.length} throwaway directories made`);
if (left > 0) {
  console.error(`FAIL: ${left} throwaway directories or processes were left behind.`);
  process.exit(1);
}
console.log('Cleanup check: no throwaway MySQL server, directory or process of this run left behind.');
process.exit(failed ? 1 : 0);
