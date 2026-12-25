// macOS's access-control lists, for file-access-lists.test.ts: an entry that every file and folder
// made below a folder inherits, and what `ls -le` shows. Only on folders in the test's own
// temporary folder, and only with macOS's own chmod and ls; no other user is needed.

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Why a case that needs macOS's access-control lists cannot run, or false where it can. */
export const NOT_MACOS: string | false = process.platform === 'darwin' ? false : 'inherited access-control lists of this kind are macOS\'s';

/** Read, for an account every Mac has, on the folder and on everything made in it. */
const ENTRY = 'user:nobody allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit';

/** Gives a folder an entry that what is made in it inherits. */
export function giveInherited(folder: string): void {
  execFileSync('/bin/chmod', ['+a', ENTRY, folder]);
}

/** Gives a file or folder an entry of its own that lets `nobody` read it, as an older version's files inherited it. */
export function letNobodyRead(path: string, folder: boolean): void {
  execFileSync('/bin/chmod', ['+a', folder ? ENTRY : 'user:nobody allow read,readattr,readextattr,readsecurity', path]);
}

/** The entries of a file's or a folder's own list, as `ls -le` prints them; always `[]` off macOS. */
export function entriesOf(path: string): string[] {
  if (NOT_MACOS) return [];
  return execFileSync('/bin/ls', ['-led', path], { encoding: 'utf8' }).split('\n').slice(1).map((line) => line.trim()).filter(Boolean);
}

/**
 * Lists `folder` with `ls -lea` again and again while `work` runs, and returns every sight of a
 * file whose name matches `name` and that had content: ls reads the size first and the list after
 * it. So an entry seen on a file with content was still there when the content was.
 */
export async function watched(folder: string, name: RegExp, scratch: string, work: () => Promise<void>): Promise<{ seen: number; withEntry: string[] }> {
  const out = join(scratch, 'watched.txt');
  const end = join(scratch, 'watched.end');
  rmSync(end, { force: true });
  const child = spawn('/bin/sh', ['-c', 'while [ ! -e "$1" ]; do /bin/ls -lea "$2" 2>/dev/null; done > "$3"', 'sh', end, folder, out], { stdio: 'ignore' });
  const ended = new Promise((resolve) => child.on('close', resolve));
  try {
    await work();
  } finally {
    writeFileSync(end, '');
    await ended;
  }
  let seen = 0;
  const withEntry = new Set<string>();
  const lines = readFileSync(out, 'utf8').split('\n');
  lines.forEach((line, i) => {
    // -rw-------+ 1 owner group 312 25 Dec 09:00 <name>
    const m = /^-\S+\s+\d+\s+\S+\s+.*?\s(\d+)\s+\d+\s+\w+\s+[\d:]+\s(.+)$/.exec(line) ?? /^-\S+\s+\d+\s+\S+\s+.*?\s(\d+)\s+\w+\s+\d+\s+[\d:]+\s(.+)$/.exec(line);
    if (!m || Number(m[1]) === 0 || !name.test(m[2]!)) return;
    seen += 1;
    if (/^ \d+: /.test(lines[i + 1] ?? '')) withEntry.add(`${m[2]}: ${lines[i + 1]!.trim()}`);
  });
  return { seen, withEntry: [...withEntry] };
}

/** Gives a file or folder this entry of its own, in chmod's words. */
export function giveEntry(path: string, entry: string): void {
  execFileSync('/bin/chmod', ['+a', entry, path]);
}

/** Takes every entry off a folder of the test's own and all it holds: some deny their own removal. */
export function takeAllOff(folder: string): void {
  if (!NOT_MACOS) execFileSync('/bin/chmod', ['-RN', folder]);
}
