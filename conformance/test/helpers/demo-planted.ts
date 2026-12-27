// What someone else could leave in the temporary folder for the next `chopmark demo` to find
// (rulings R2-LEFT-1 to R2-SIGNAL-1), and the shared memory of a Postgres (R2-SHM-1 and -2).
//
// A planted folder starts as a true leftover: one demo is killed, and its top files (the marker,
// the lock and the like) are copied under other names of the same form. So these cases do not know
// what the marker or the lock is called, only that a killed demo's folder has them.
//
// Shared memory: Postgres makes one small System V segment for a cluster, and takes the inode
// number of the cluster's folder as its key. By that number a case knows the segments of its own
// clusters. Other segments of this user are never counted, touched or removed.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { sleep, waitFor } from './chopmark.ts';
import { alive, clusterOf, contents, dataDirOf, killedDemo, kill, stopRest, walk, type DemoRun, type Ground } from './demo.ts';

export interface Kit {
  /** The top files of a killed demo's folder, by name; each is copied into every planted folder. */
  files: Map<string, Buffer>;
  /** The name of the killed demo's folder, and what its cluster and data directory are called in it. */
  name: string;
  cluster: string;
  data: string;
  /** postmaster.pid as that Postgres wrote it. */
  pidFile: string;
}

/** Kills a demo, stops what it left, keeps what a planted folder needs, and removes the folder and its segment. */
export async function kitOf(g: Ground): Promise<Kit> {
  const left = await killedDemo(g);
  const cluster = clusterOf(left.folder);
  const pidFile = readFileSync(join(cluster, 'postmaster.pid'), 'utf8');
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(left.folder)) {
    const bytes = contents(join(left.folder, name));
    if (bytes) files.set(name, bytes);
  }
  const kit = { files, name: basename(left.folder), cluster: basename(cluster), data: basename(dataDirOf(left.folder)), pidFile };
  const key = segmentKey(cluster);
  await stopRest(left);
  removeOwnSegments([key]);
  rmSync(left.folder, { recursive: true, force: true });
  return kit;
}

/** Another name of the form a demo gives. */
export const demoName = (kit: Kit): string => kit.name.replace(/[0-9a-f]+$/, (digits) => randomBytes(digits.length).toString('hex').slice(0, digits.length));

/** Plants a folder with a demo's name and files: everything a true leftover has but its cluster and data directory. */
export function plant(g: Ground, kit: Kit, leaveOut: (name: string) => boolean = () => false): string {
  const folder = join(g.tmp, demoName(kit));
  mkdirSync(folder, { mode: 0o700 });
  for (const [name, bytes] of kit.files) if (!leaveOut(name)) writeFileSync(join(folder, name), bytes, { mode: 0o600 });
  return folder;
}

/** What is in a folder: kinds, sizes and the bytes of small files, without times. */
export function listing(folder: string): string {
  return walk(folder)
    .map((path) => {
      const s = lstatSync(path);
      return `${path} ${s.mode.toString(8)} ${s.isFile() ? `${s.size} ${s.size < 100_000 ? readFileSync(path, 'base64') : ''}` : ''}`;
    })
    .join('\n');
}

/** A folder of the person's, with a file, a folder and what a demo's folder has: none of it may change. */
export function victimFolder(at: string, kit: Kit): string {
  mkdirSync(join(at, 'sub'), { recursive: true, mode: 0o700 });
  writeFileSync(join(at, 'keep.txt'), 'a file of the person\n');
  writeFileSync(join(at, 'sub', 'keep.txt'), 'another\n');
  for (const [name, bytes] of kit.files) writeFileSync(join(at, name), bytes, { mode: 0o600 });
  return at;
}

// ---- programs that only look like the demo's --------------------------------------------------------

export interface Decoy {
  pid: number;
  /** The signals it got; it obeys none that can be caught. */
  signals(): string[];
}

/** A program that a process list shows as `<name> <word> ...args`, that writes down each signal and goes on. */
export async function decoy(g: Ground, name: string, word: string, args: string[], cwd?: string): Promise<Decoy> {
  const own = join(g.root, `decoy-${randomBytes(4).toString('hex')}`);
  mkdirSync(own);
  const log = join(own, 'signals.txt');
  const at = cwd ?? own;
  const script = `for s in TERM INT QUIT HUP; do trap "echo $s >> '${log}'" $s; done\necho ready >> '${log}'\nwhile :; do /bin/sleep 0.1; done\n`;
  // The shell reads the script by its bare name from its folder, so the name is the second word.
  writeFileSync(join(at, word), script);
  const child = spawn('/bin/bash', ['-c', 'name="$1"; shift; exec -a "$name" /bin/bash "$@"', 'x', name, word, ...args], { cwd: at, stdio: 'ignore', detached: true });
  child.unref();
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  await waitFor('a decoy to start', async () => lines().includes('ready'), 10_000, 10);
  return { pid: child.pid!, signals: () => lines().filter((l) => l !== 'ready') };
}

// ---- shared memory ------------------------------------------------------------------------------------

export interface Segment {
  id: number;
  key: number;
  attached: number;
  creator: number;
}

/** The System V shared memory segments of this machine that this user made. */
export function segments(): Segment[] {
  if (process.platform === 'linux') {
    // key shmid perms size cpid lpid nattch uid ...
    const rows = readFileSync('/proc/sysvipc/shm', 'utf8').trim().split('\n').slice(1).map((l) => l.trim().split(/\s+/).map(Number));
    return rows.filter((r) => r[7] === process.getuid!()).map((r) => ({ id: r[1]!, key: r[0]! >>> 0, creator: r[4]!, attached: r[6]! }));
  }
  const user = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
  const out = spawnSync('/usr/bin/ipcs', ['-ma'], { encoding: 'utf8' }).stdout ?? '';
  // m ID KEY MODE OWNER GROUP CREATOR CGROUP NATTCH SEGSZ CPID LPID ...
  return out
    .split('\n')
    .filter((l) => /^m\s/.test(l))
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f[4] === user)
    .map((f) => ({ id: Number(f[1]), key: Number(f[2]) >>> 0, attached: Number(f[8]), creator: Number(f[10]) }));
}

/** The key Postgres gives the segment of a cluster: the low 32 bits of its folder's inode number. */
export const segmentKey = (cluster: string): number => Number(lstatSync(cluster, { bigint: true }).ino & 0xffffffffn);

export const segmentsOf = (key: number): Segment[] => segments().filter((s) => s.key === key);

export interface HeldCluster {
  key: number;
  /** Lets the folder go; its inode number can be given again from then on. */
  close(): void;
}

/**
 * The key of a cluster, with its folder held open. Once a folder is removed, a file system such as
 * ext4 can give its inode number to the next new folder, and other test files make clusters at the
 * same time: one of those could then have a segment with this key. An open folder keeps its number,
 * removed or not. So a case that looks for the key after the demo removed the folder holds it until then.
 */
export function holdCluster(cluster: string): HeldCluster {
  // Opened first: the number is then read from the folder that is held, whatever the path names later.
  const fd = openSync(cluster, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    return { key: Number(fstatSync(fd, { bigint: true }).ino & 0xffffffffn), close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** For a failure's message: a segment, and the process that made it, with its parent and command line. */
export function describeSegment(s: Segment): string {
  const maker = spawnSync('ps', ['-ww', '-o', 'pid=,ppid=,command=', '-p', String(s.creator)], { encoding: 'utf8' }).stdout?.trim();
  return `${JSON.stringify(s)}, made by (pid, parent, command): ${maker || `${s.creator}, which has ended`}`;
}

/** Removes the segments of this case's own clusters that nothing uses any more. */
export function removeOwnSegments(keys: number[]): void {
  for (const s of segments()) if (keys.includes(s.key) && s.attached === 0 && !alive(s.creator)) spawnSync('ipcrm', ['-m', String(s.id)], { stdio: 'ignore' });
}

const HOLDER = `
import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.shmat.restype = ctypes.c_void_p
libc.shmat.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
libc.shmctl.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
made = libc.shmget(int(sys.argv[1]), 56, 0o1000 | 0o2000 | 0o600)
if made < 0:
    print('failed', ctypes.get_errno(), flush=True)
    sys.exit(1)
if sys.argv[2] == 'attach':
    libc.shmat(made, None, 0)
print('made', made, flush=True)
sys.stdin.read()
libc.shmctl(made, 0, None)
`;

export interface Held {
  id: number;
  key: number;
  pid: number;
  /** Removes the segment, by its id, and ends the program that made it. */
  end(): Promise<void>;
}

/** A segment made by a program of the test, which stays alive; attached to it or not. */
export async function holdSegment(attach: boolean): Promise<Held> {
  // A key of its own, which no inode number gives at the same time.
  const key = 0x7e000000 + (randomBytes(3).readUIntBE(0, 3) & 0xffffff);
  const child: ChildProcess = spawn('python3', ['-I', '-c', HOLDER, String(key), attach ? 'attach' : 'leave'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let said = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (said += d));
  const id = await waitFor('a shared memory segment', async () => /^made (\d+)$/m.exec(said)?.[1], 10_000, 10);
  return {
    id: Number(id),
    key,
    pid: child.pid!,
    end: async () => {
      child.stdin!.end();
      for (let i = 0; i < 100 && alive(child.pid!); i++) await sleep(20);
      kill(child.pid!, 'SIGKILL');
      if (segments().some((s) => s.id === Number(id) && s.key === key)) spawnSync('ipcrm', ['-m', id], { stdio: 'ignore' });
    },
  };
}

/** The kit's postmaster.pid with another process id, data directory and segment. */
export function pidFileWith(kit: Kit, o: { pid: number; dataDir: string; segment?: { key: number; id: number } }): string {
  const lines = kit.pidFile.split('\n');
  lines[0] = String(o.pid);
  lines[1] = o.dataDir;
  if (o.segment) lines[6] = `${String(o.segment.key).padStart(9)} ${String(o.segment.id).padStart(9)}`;
  return lines.join('\n');
}

/** A process id that no process has: one that has just ended. */
export function deadPid(): number {
  return Number(spawnSync('/bin/sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim());
}

/** Waits until the demo is past the leftovers: it says which Postgres it found after them. */
export async function pastLeftovers(run: DemoRun, timeoutMs = 45_000): Promise<void> {
  await waitFor(
    'the demo to be past the leftovers',
    async () => {
      if (/Postgres \d+ found/.test(run.shown())) return true;
      if (run.ended()) throw new Error(`The demo ended before that. It showed:\n${run.shown()}`);
      return undefined;
    },
    timeoutMs,
    20,
  ).catch((error: Error) => {
    if (!error.message.includes('It showed')) error.message += ` It showed:\n${run.shown()}`;
    throw error;
  });
}

