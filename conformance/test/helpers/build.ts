// What the chopmark build under test supports, and the words that differ between a build with
// MySQL support and one without (ruling R8 of the owner's decisions, 21 December 2026: MySQL ships
// inside the 0.4.0 download as a preview, so the binary the Postgres suite tests in a release is one
// with MySQL support, while a build from source without the cargo feature serves Postgres alone).
//
// A case that depends on the kind of build asks it here, once per process, and asserts what is right
// for that kind; it never skips. The kind is learned from what the binary does, not from what it
// says of itself: `init` given a mysql:// connection string to a socket that does not exist. A build
// without MySQL support refuses that by name before it connects; a build with it tries the socket and
// fails another way. Nothing is created either way (the data directory named does not exist, and no
// server is reached). The help text's line of supported databases is then checked against that
// kind (PG-R8-01, MY-R8-03), so the two say the same or a case fails.

import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { chopmarkCommand, type CliResult } from './chopmark.ts';

/** The last line of `chopmark help` on a build with MySQL support (ruling R8). */
export const SUPPORTED_WITH_MYSQL = 'Databases this build supports: PostgreSQL, MySQL (preview).';
/** The same on a build without it. */
export const SUPPORTED_POSTGRES_ONLY = 'Databases this build supports: PostgreSQL.';
/** What a build without MySQL support says to a mysql:// connection string (plan section 4). */
export const WITHOUT_MYSQL = 'This build of Chopmark was made without MySQL support. Nothing was changed.';
/**
 * What `init` says on a MySQL connection before it asks for apply (ruling R8): that MySQL support is
 * a preview, and where its limits are written. Two sentences, in this order, in one paragraph.
 */
export const MYSQL_PREVIEW = ['MySQL support in this release is a preview.', 'Its limits are written in docs/NOTES.md and at https://chopmark.dev/docs/mysql/.'] as const;
/** The two sentences as one paragraph reads them once its lines are joined. */
export const MYSQL_PREVIEW_TEXT = MYSQL_PREVIEW.join(' ');

/** Lines joined where the terminal wrapping broke them (as helpers/scenario.ts `unwrapped`). */
export function joined(output: string): string {
  return output.replace(/\n +/g, ' ');
}

/** Runs a chopmark build (`command`: its words; default the build under test) with a clean environment. */
export function runBuild(command: string[] | undefined, args: string[], options: { cwd: string; env?: Record<string, string>; input?: string; timeoutMs?: number }): Promise<CliResult> {
  const [program, ...prefix] = command ?? chopmarkCommand();
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) env[k] = v;
  return new Promise((resolveRun, reject) => {
    const child = spawn(program!, [...prefix, ...args], { cwd: options.cwd, env: { ...env, ...(options.env ?? {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${program} ${args.join(' ')} did not finish in time.\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 30_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

/** The help text's line of supported databases, as one line, or undefined when it has none. */
export async function supportedLine(command: string[] | undefined, cwd: string): Promise<{ line: string | undefined; last: string; help: CliResult }> {
  const help = await runBuild(command, ['help'], { cwd });
  const text = joined(help.stdout);
  const line = /Databases this build supports: [^\n]*?\.(?=\s*$|\n)/m.exec(text)?.[0];
  const last = help.stdout.trimEnd().split('\n').at(-1)?.trim() ?? '';
  return { line, last, help };
}

const kinds = new Map<string, Promise<{ mysql: boolean; probe: CliResult }>>();

/**
 * Whether a build has MySQL support, from what its init does with a mysql:// string (see the top of
 * this file). `cwd` is an existing folder of the test's own; nothing is written in it.
 */
export function buildHasMysql(command: string[] | undefined, cwd: string): Promise<{ mysql: boolean; probe: CliResult }> {
  const key = (command ?? chopmarkCommand()).join(' ');
  let known = kinds.get(key);
  if (!known) {
    const nowhere = join(cwd, 'no-such-folder-for-the-build-probe');
    known = runBuild(command, ['init', '--dir', join(nowhere, 'data'), '--tables', 'app.t', '--approver', 'test reviewer', '--apply'], {
      cwd,
      env: { CHOPMARK_DATABASE_URL: `mysql://probe:probe@localhost/app?socket=${encodeURIComponent(join(nowhere, 'mysql.sock'))}`, CHOPMARK_PASSPHRASE: 'a passphrase long enough for the probe' },
    }).then((probe) => {
      if (probe.code === 0) throw new Error(`the build probe's init succeeded, which it cannot: ${probe.stdout}${probe.stderr}`);
      return { mysql: !joined(probe.stderr).includes(WITHOUT_MYSQL), probe };
    });
    kinds.set(key, known);
  }
  return known;
}
