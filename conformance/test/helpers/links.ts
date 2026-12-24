// For the tests of links and other odd entries in the data directory: files whose content, mode
// and modification time must not change, and what a refusal must say. Every link in those tests
// points to a dummy file in the test's own temporary folder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CliResult } from './chopmark.ts';
import { unwrapped } from './scenario.ts';

const LONG_AGO = new Date('2020-01-02T03:04:05Z');

export interface Canary {
  path: string;
  /** Fails when the file's content, mode or modification time is not what it was. */
  unchanged(label: string): void;
}

/** A dummy file with an old modification time, so that any write to it shows. */
export function canary(path: string, content = 'canary: this file is not Chopmark\'s\n', mode = 0o644): Canary {
  writeFileSync(path, content);
  chmodSync(path, mode);
  utimesSync(path, LONG_AGO, LONG_AGO);
  return {
    path,
    unchanged: (label) => {
      assert.equal(readFileSync(path, 'utf8'), content, `${label}: Chopmark wrote into the file outside`);
      const now = statSync(path);
      assert.equal(now.mode & 0o7777, mode, `${label}: the mode of the file outside changed`);
      assert.equal(now.mtimeMs, LONG_AGO.getTime(), `${label}: the modification time of the file outside changed`);
    },
  };
}

/** Every entry under `dir`, links not followed: its kind and mode, a file's content (hashed) and time of change, a link's target. */
export function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string, shown: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      const info = lstatSync(path);
      const mode = (info.mode & 0o7777).toString(8);
      const label = shown ? `${shown}/${name}` : name;
      if (info.isSymbolicLink()) out.push(`${label} link to ${readlinkSync(path)}`);
      else if (info.isDirectory()) {
        out.push(`${label} folder ${mode}`);
        walk(path, label);
      } else if (info.isFile()) out.push(`${label} file ${mode} ${info.mtimeMs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
      else out.push(`${label} other ${mode}`);
    }
  };
  walk(dir, '');
  return out;
}

/** The command refused, naming `name` in the data directory, and said what is wrong with it. */
export function refusedEntry(result: CliResult, name: string, what: RegExp, label: string): void {
  const all = `${label}:\n${result.stdout}\n${result.stderr}`;
  assert.notEqual(result.code, 0, `the command did not refuse. ${all}`);
  const said = unwrapped(result.stderr);
  assert.ok(said.includes(`.chopmark/${name}`), `the message does not name ${name}. ${all}`);
  // The words are looked for outside the paths, which may hold them.
  assert.match(said.replace(/\S*\/\S*/g, ' '), what, `the message does not say what is wrong with ${name}. ${all}`);
}

export const A_LINK = /\blink|not a (plain|regular) file/i;
/** What a refusal says of a changes folder that is not a real folder. */
export const NOT_A_FOLDER = /\blink|not a (real |plain )?folder/i;

/** For git, run by a test or by init: a HOME that holds nothing, so that the person's settings are neither read nor changed. */
export const GIT_ENV = { HOME: join(tmpdir(), 'chopmark-no-such-home'), XDG_CONFIG_HOME: join(tmpdir(), 'chopmark-no-such-home'), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };

/** Runs git with none of the person's own settings, and returns what it printed. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=tests', '-c', 'user.email=tests', '-c', 'core.symlinks=true', ...args], {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    stdio: 'pipe',
    encoding: 'utf8',
  });
}

/** init names .gitignore and gives the line to add to it by hand. */
export function saysIgnoreLine(said: string): void {
  assert.match(said, /\.gitignore/, said);
  assert.match(said, /(?<![\w.~/-])\/\.mcp\.json(?![\w/])/, `init does not give the line /.mcp.json to add by hand:\n${said}`);
}

/** init names .mcp.json and gives the whole entry to add by hand: the address, and the token that works. */
export function saysClientEntry(said: string, port: number, tokenSha256: string): void {
  assert.match(said, /\.mcp\.json/, said);
  assert.ok(said.includes(`http://localhost:${port}/mcp`), `init does not give the address to add by hand:\n${said}`);
  const token = /\bBearer ([\w+/=-]+)/.exec(said)?.[1];
  assert.ok(token, `init does not give the header to add by hand:\n${said}`);
  assert.equal(createHash('sha256').update(token).digest('hex'), tokenSha256, 'the token init shows is not the one it made');
}

// ---- third round ----------------------------------------------------------------------------

/** Why a case about letter case cannot run where `dir` is, or false where it can. */
export function caseSensitive(dir: string): string | false {
  const probe = join(dir, 'case-probe');
  writeFileSync(probe, '');
  const same = existsSync(join(dir, 'CASE-PROBE'));
  rmSync(probe);
  return same ? false : 'the file system of the temporary folder tells upper from lower case, so CONFIG.JSON is another file than config.json';
}

const quoted = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The cautious form of init's warning, for when git gave no clear answer about `name`. */
const cautious = (name: string) => new RegExp(`could not confirm that (\\S*/)?${quoted(name)} is kept out of git`, 'i');

/** Where `said` warns that git could record `name`, in either form; -1 when it does not. */
export function gitWarningAt(said: string, name: string): number {
  const n = quoted(name);
  const forms = [`${n} is tracked`, `git tracks \\S*${n}`, `${n} (is )?not ignored`, `${n} could be committed`, cautious(name).source];
  return said.search(new RegExp(forms.join('|'), 'i'));
}

/** init warns about `name`, and the warning says what the file holds. With `only`, it is the cautious form, with how to check. */
export function warnsOfGit(said: string, name: string, holds: RegExp, only?: 'cautious'): void {
  const at = only ? said.search(cautious(name)) : gitWarningAt(said, name);
  assert.notEqual(at, -1, `no ${only ?? ''} warning about ${name}:\n${said}`);
  const warning = said.slice(at, at + 600);
  assert.match(warning, holds, `the warning about ${name} does not say what the file holds:\n${said}`);
  if (only) assert.match(warning, /\bgit (-C \S+ )?(status|ls-files|check-ignore)\b/, `the warning about ${name} does not say how to check:\n${said}`);
}

/** Runs each `git ... rm --cached ...` line init printed, as a person would paste it, from the folder init ran in. */
export function runAdvice(cwd: string, stdout: string): void {
  const commands = stdout.split('\n').map((line) => line.trim()).filter((line) => /^git .*\brm --cached /.test(line));
  assert.ok(commands.length > 0, `init gives no git rm --cached command:\n${stdout}`);
  for (const command of commands) {
    try {
      execFileSync('/bin/sh', ['-c', command], { cwd, env: { ...process.env, ...GIT_ENV }, stdio: 'pipe' });
    } catch (error) {
      assert.fail(`the command init gives does not work: ${command}\n${String((error as { stderr?: Buffer }).stderr)}`);
    }
  }
}

/** After git add --all in the repository, nothing staged holds a role's password or the agent token. */
export function nothingSecretStaged(repository: string): void {
  git(repository, 'add', '--all');
  const added = git(repository, 'diff', '--cached').split('\n').filter((line) => line.startsWith('+'));
  assert.ok(!added.some((line) => /"(reader|writer)Url"|Bearer /.test(line)), `a secret is staged, in one of: ${git(repository, 'diff', '--cached', '--name-only')}`);
}

/** The last lines of every init that worked. */
export function saysSetupDone(said: string): void {
  assert.match(said, /Start Chopmark and leave it running/, `init does not give its closing lines:\n${said}`);
  assert.match(said, /SEPARATE-USER\.md/, `init does not give its closing lines:\n${said}`);
}

/** init left `name` alone, and says so. */
export function saysLeft(said: string, name: string): void {
  assert.match(said, new RegExp(`${quoted(name)}.{0,200}(left as it is|did not (read or )?change|not changing it)`, 'i'), `init does not say that it left ${name} alone:\n${said}`);
}

/** Entries that make git take `folder` for a bare repository. git is told to run a program there, which makes the file `ran`. */
export function likeABareRepository(folder: string, ran: string): void {
  for (const name of ['objects', 'refs']) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, 'keep'), '');
  }
  writeFileSync(join(folder, 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(folder, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${ran}';false"\n`);
}

/** What init says when a step on the data directory fails after its SQL (ruling R-MSG-2). */
export function saysPasswordsChanged(stderr: string): void {
  const said = unwrapped(stderr);
  assert.doesNotMatch(said, /nothing (was|has been) changed/i, said);
  assert.match(said, /passwords\b[^.]*\b(already changed|changed already)|already changed\b[^.]*\bpasswords/i, `init does not say that the passwords were already changed: ${said}`);
  assert.match(said, /data directory\b.{0,200}\b(does|do) not hold (them|the new)/i, `init does not say that the data directory does not hold them: ${said}`);
  assert.match(said, /\binit (again with )?--replace\b/, `init does not say to run init --replace again: ${said}`);
}
