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

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-concurrency=${process.env.CHOPMARK_TEST_MYSQL_CONCURRENCY?.trim() || '3'}`, '--test-timeout=600000', ...files], {
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 256 * 1024 * 1024,
  env: { ...process.env, CHOPMARK_TEST_SCRATCH: base, CHOPMARK_TEST_MYSQL_RUN_LOG: runLog },
});
const output = result.stdout.toString();
process.stdout._handle?.setBlocking?.(true);
process.stderr._handle?.setBlocking?.(true);
process.stdout.write(output);
const count = (name) => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(output)?.[1] ?? '0');
const failed = result.status !== 0 || count('fail') > 0 || count('cancelled') > 0;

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
