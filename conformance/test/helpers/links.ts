// For the tests of links and other odd entries in the data directory: files whose content, mode
// and modification time must not change, and what a refusal must say. Every link in those tests
// points to a dummy file in the test's own temporary folder.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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

/** Runs git with none of the person's own settings, and returns what it printed. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=tests', '-c', 'user.email=tests', '-c', 'core.symlinks=true', ...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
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
