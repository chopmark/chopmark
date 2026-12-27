// Drives `chopmark demo` from outside, for the demo*.test.ts files: a person's terminal, signals,
// the processes and listeners it has, and the folder it makes.
//
// The terminal. mysql/helpers/other-user.ts runs a command in one too, but it cannot say the
// command's process id, send it a signal or close the terminal, and the command is the leader of
// the terminal's session, as it never is for a person. So this file has a small program of its
// own (python3's pty module, as there): a stand-in for a shell starts the demo as its foreground
// job. When the demo is killed the "shell" goes on for a moment, so what the demo started is not
// hung up with it: a real shell does the same.
//
// Every case has a ground of its own (withGround): a folder directly under /tmp, so that the
// path of a socket in it stays short, which is the demo's TMPDIR, HOME and current folder. The
// ground's end stops, by process id, every process whose command line names that folder, and
// removes it.

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join, relative } from 'node:path';
import pg from 'pg';
import { chopmarkCommand, sleep, waitFor } from './chopmark.ts';
import { PG_BIN, textTypes } from './cluster.ts';
import { freePort } from './ports.ts';

const TERMINAL = `
import fcntl, json, os, pty, select, signal, struct, sys, termios
options = json.loads(sys.argv[1])
command = sys.argv[2:]
said, say = os.pipe()
def usual(*which):
    for one in which:
        signal.signal(one, signal.SIG_DFL)
shell, terminal = pty.fork()
if shell == 0:
    os.close(3)
    os.close(said)
    usual(signal.SIGHUP, signal.SIGINT, signal.SIGTERM, signal.SIGPIPE)
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
    job = os.fork()
    if job == 0:
        os.setpgid(0, 0)
        os.tcsetpgrp(0, os.getpgrp())
        usual(signal.SIGTTOU)
        if options.get('outputTo'):
            os.dup2(os.open(options['outputTo'], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 1)
        if options.get('inputFrom'):
            os.dup2(os.open(options['inputFrom'], os.O_RDONLY), 0)
        os.write(say, b'pid %d\\n' % os.getpid())
        os.execvp(command[0], command)
    status = os.waitpid(job, 0)[1]
    os.write(say, (b'exit %d\\n' % os.WEXITSTATUS(status)) if os.WIFEXITED(status) else (b'signal %d\\n' % os.WTERMSIG(status)))
    try:
        os.tcsetpgrp(0, os.getpgrp())
    except OSError:
        pass
    os._exit(0)
os.close(say)
closing = []
signal.signal(signal.SIGUSR1, lambda *_: closing.append(True))
inputs = [terminal, 0, said]
over = False
while True:
    if closing and terminal in inputs:
        inputs.remove(terminal)
        os.close(terminal)
    ready = select.select(inputs, [], [], 0.1)[0]
    if terminal in ready:
        try:
            data = os.read(terminal, 65536)
        except OSError:
            data = b''
        if data:
            os.write(1, data)
        else:
            inputs.remove(terminal)
    if said in ready:
        data = os.read(said, 4096)
        if data:
            os.write(3, data)
        else:
            inputs.remove(said)
            over = True
    if 0 in ready:
        typed = os.read(0, 4096)
        if not typed:
            # The test's own process ended: the terminal closes, as a window would.
            inputs.remove(0)
            closing.append(True)
        elif terminal in inputs:
            os.write(terminal, typed)
    if over and terminal not in ready:
        break
`;

/** Why no case that needs a terminal can run here, or false. */
export const NO_TERMINAL: string | false = spawnSync('python3', ['-I', '-c', 'import pty'], { stdio: 'ignore' }).status === 0 ? false : 'needs python3, which gives the demo a terminal';

export interface Ended {
  /** The exit code; null when a signal ended the demo, or when its terminal was closed (then nobody is left to ask). */
  code: number | null;
  signal: number | null;
}

export interface DemoRun {
  /** All that the terminal showed so far, without styling. */
  shown(): string;
  pid(): Promise<number>;
  ended(): boolean;
  /** Types these characters; a line needs its own "\n". */
  type(text: string): void;
  /** Sends the demo alone a signal. */
  signal(name: NodeJS.Signals): Promise<void>;
  /** Closes the terminal, as closing its window does. */
  closeTerminal(): void;
  finish(timeoutMs?: number): Promise<Ended>;
  /** Ends the demo if it is there: SIGTERM, so that it can clean up what this file does not know of, then SIGKILL. */
  destroy(): Promise<void>;
}

export interface DemoOptions {
  env?: Record<string, string>;
  cwd?: string;
  /** Standard output goes to this file; the terminal is still standard input. */
  outputTo?: string;
  /** Standard input is this file; the terminal is still standard output. */
  inputFrom?: string;
}

export interface Ground {
  /** The case's own folder, under /tmp. */
  root: string;
  /** The demo's temporary folder: empty until a demo starts. */
  tmp: string;
  home: string;
  /** The demo's current folder: empty. */
  cwd: string;
  /** Starts `chopmark demo` with these arguments in a terminal. */
  start(args: string[], options?: DemoOptions): DemoRun;
  /** Another folder whose processes and files the end of the case removes (a demo's own, found outside root). */
  alsoRemove(folder: string): void;
}

/** The environment of the demo: this process's, without what the person running the tests has set for Postgres or Chopmark. */
export function demoEnv(g: { tmp: string; home: string }, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(CHOPMARK_|PG)/.test(k)) env[k] = v;
  return { ...env, TMPDIR: g.tmp, HOME: g.home, TERM: 'xterm', NO_COLOR: '1', ...extra };
}

function start(g: Ground, args: string[], options: DemoOptions): DemoRun {
  const settings = JSON.stringify({ outputTo: options.outputTo, inputFrom: options.inputFrom });
  const child: ChildProcess = spawn('python3', ['-I', '-c', TERMINAL, settings, ...chopmarkCommand(), 'demo', ...args], {
    cwd: options.cwd ?? g.cwd,
    env: demoEnv(g, options.env),
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let output = '';
  let said = '';
  let over = false;
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (output += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (output += d));
  (child.stdio[3] as NodeJS.ReadableStream).setEncoding('utf8').on('data', (d: string) => (said += d));
  child.stdin!.on('error', () => {});
  child.on('close', () => (over = true));
  /** Waits for the end, and leaves no timer behind that would keep the test file running. */
  const closed = async (timeoutMs: number): Promise<boolean> => {
    for (const deadline = Date.now() + timeoutMs; !over && Date.now() < deadline; ) await sleep(10);
    return over;
  };
  const pid = () => waitFor('the demo to start', async () => Number(/^pid (\d+)$/m.exec(said)?.[1]) || undefined, 10_000, 5);
  return {
    shown: () => output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, ''),
    pid,
    ended: () => over,
    type: (text) => void child.stdin!.write(text),
    signal: async (name) => {
      const id = await pid();
      if (/^(exit|signal) /m.test(said)) return;
      try {
        process.kill(id, name);
      } catch {
        // It ended just now.
      }
    },
    closeTerminal: () => void child.kill('SIGUSR1'),
    finish: async (timeoutMs = 45_000) => {
      if (!(await closed(timeoutMs))) throw new Error(`The demo did not end in ${timeoutMs / 1000} s. It showed:\n${output}\n${processTree(g.root, await pid())}`);
      const code = /^exit (\d+)$/m.exec(said)?.[1];
      const signal = /^signal (\d+)$/m.exec(said)?.[1];
      return { code: code === undefined ? null : Number(code), signal: signal === undefined ? null : Number(signal) };
    },
    destroy: async () => {
      const id = Number(/^pid (\d+)$/m.exec(said)?.[1]);
      // After its terminal was closed the demo can outlive the program that says how it ended.
      const there = () => id > 0 && !/^(exit|signal) /m.test(said) && commandOf(id).includes(' demo');
      if (there()) {
        kill(id, 'SIGCONT');
        kill(id, 'SIGTERM');
        for (let i = 0; i < 100 && there(); i++) await sleep(50);
        if (there()) kill(id, 'SIGKILL');
      }
      if (!(await closed(3000))) child.kill('SIGKILL');
      await closed(3000);
    },
  };
}

/** Runs a case on a ground of its own, and leaves no process and no file of it. */
export async function withGround(run: (g: Ground) => Promise<void>): Promise<void> {
  const g = newGround();
  try {
    await run(g);
  } finally {
    await endGround(g);
  }
}

/** What the end of a ground stops and removes besides its own folder. */
const others = new WeakMap<Ground, { folders: string[]; runs: DemoRun[] }>();

/** A ground that several cases of a file share; the file ends it with endGround in after(). */
export function newGround(): Ground {
  const root = mkdtempSync('/tmp/chopmark-test-');
  const g: Ground = {
    root,
    tmp: join(root, 't'),
    home: join(root, 'home'),
    cwd: join(root, 'cwd'),
    alsoRemove: (folder) => void others.get(g)!.folders.push(folder),
    start: (args, options = {}) => {
      const run = start(g, args, options);
      others.get(g)!.runs.push(run);
      return run;
    },
  };
  others.set(g, { folders: [], runs: [] });
  for (const folder of [g.tmp, g.home, g.cwd]) mkdirSync(folder, { mode: 0o700 });
  return g;
}

export async function endGround(g: Ground): Promise<void> {
  // The demo first: it could start more, and its own command line does not name the folder.
  for (const run of others.get(g)!.runs) await run.destroy();
  const folders = [g.root, ...others.get(g)!.folders];
  const rest = () => folders.flatMap((folder) => processesNaming(folder)).filter((p) => p.pid !== process.pid);
  // SIGQUIT is Postgres's immediate stop, and ends Chopmark as well; what is left is killed.
  for (const p of rest()) kill(p.pid, 'SIGCONT');
  for (const p of rest()) kill(p.pid, 'SIGQUIT');
  for (let i = 0; i < 40 && rest().length > 0; i++) await sleep(50);
  for (const p of rest()) kill(p.pid, 'SIGKILL');
  for (let i = 0; i < 40 && rest().length > 0; i++) await sleep(50);
  for (const folder of folders) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function kill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

// ---- the screen ---------------------------------------------------------------------------------

export interface Screen {
  text: string;
  port: number;
  /** The sample change's id. */
  id: string;
  passphrase: string;
  /** The demo's own folder, as the line for an agent names it. */
  folder: string;
  tokenFile: string;
  /** The whole line that connects an agent. */
  agentLine: string;
}

/** The addresses of changes shown so far, in order. */
export function changeAddresses(text: string): { port: number; id: string }[] {
  return [...text.matchAll(/http:\/\/localhost:(\d+)\/changes\/([0-9a-f]{8}-[0-9a-f-]{27})/g)].map((m) => ({ port: Number(m[1]), id: m[2]! }));
}

/** Waits for the demo's screen: the sample change's address, and after it how to stop. */
export async function screenOf(run: DemoRun, timeoutMs = 60_000): Promise<Screen> {
  const text = await waitFor(
    'the screen of the demo',
    async () => {
      const shown = run.shown();
      const at = shown.search(/\/changes\/[0-9a-f]{8}-/);
      if (at >= 0 && /Ctrl\+C[^]*\n/.test(shown.slice(at))) return shown;
      if (run.ended()) {
        const { code, signal } = await run.finish();
        throw new Error(`The demo ended before its screen (exit ${code}, signal ${signal}). It showed:\n${shown}`);
      }
      return undefined;
    },
    timeoutMs,
    50,
  ).catch((error: Error) => {
    if (!error.message.includes('It showed')) error.message += ` It showed:\n${run.shown()}`;
    throw error;
  });
  const { port, id } = changeAddresses(text)[0]!;
  const passphrase = /made up for this demo\b[^\n]*\n\s*(\S[^\n]*)/.exec(text)?.[1]?.trim();
  if (!passphrase) throw new Error(`No passphrase "made up for this demo" on the screen:\n${text}`);
  const agentLine = text.split('\n').find((line) => line.includes('claude mcp add '))?.trim();
  if (!agentLine) throw new Error(`No line that connects an agent on the screen:\n${text}`);
  // As a shell reads it: the folder's path may be quoted.
  const words = shellWords(agentLine);
  const tokenFile = words.find((w) => w.startsWith('CHOPMARK_AGENT_TOKEN_FILE='))?.slice('CHOPMARK_AGENT_TOKEN_FILE='.length);
  if (!tokenFile) throw new Error(`The line that connects an agent names no token file: ${agentLine}`);
  return { text, port, id, passphrase, folder: join(tokenFile, '..'), tokenFile, agentLine };
}

/** The words a POSIX shell makes of a line whose first word is `claude`; nothing of that name is run. */
export function shellWords(line: string): string[] {
  const out = execFileSync('/bin/sh', ['-c', `claude() { printf '%s\\0' "$@"; }\n${line}`], { encoding: 'utf8', env: { PATH: '/nonexistent' }, cwd: '/' });
  return out.split('\0').slice(0, -1);
}

/** A text as one line, so that a sentence can be found wherever the terminal broke it. */
export const flat = (text: string): string => text.replace(/\s+/g, ' ');

// ---- processes and listeners ----------------------------------------------------------------------

/** What a process was started with, as the process list shows it; empty when there is none. */
export const commandOf = (pid: number): string => spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';

export interface Process {
  pid: number;
  parent: number;
  command: string;
}

export function processes(): Process[] {
  const out = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
  return [...out.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*)$/gm)].map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), command: m[3]! }));
}

/** For a failure's message: a demo and what is of its folder, with parent, group, session, state and age. */
export function processTree(folder: string, demo: number): string {
  const pids = processesOf(demo, folder).map((p) => p.pid);
  if (pids.length === 0) return 'No process of it is left.';
  return spawnSync('ps', ['-ww', '-o', 'pid,ppid,pgid,sess,stat,etime,command', '-p', pids.join(',')], { encoding: 'utf8' }).stdout ?? '';
}

/** Every process whose command line names `folder` (macOS: /tmp is /private/tmp, and both end alike). */
export function processesNaming(folder: string): Process[] {
  return processes().filter((p) => p.command.includes(folder));
}

/** The process `pid`, all it started that is still its child, and all whose command line names `folder`, with their children. */
export function processesOf(pid: number, folder: string): Process[] {
  const all = processes();
  const found = new Set(all.filter((p) => p.pid === pid || p.command.includes(folder)).map((p) => p.pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of all) {
      if (!found.has(p.pid) && found.has(p.parent)) {
        found.add(p.pid);
        grew = true;
      }
    }
  }
  // The stand-in for the shell, and the program that gives it its terminal, are the test's own.
  return all.filter((p) => found.has(p.pid) && !p.command.includes('TIOCSWINSZ'));
}

/** Whether a process is there and is no zombie. */
export function alive(pid: number): boolean {
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return state !== '' && !state.startsWith('Z');
}

/** Waits until none of these processes is left, and returns those that stay. */
export async function stillAlive(pids: number[], timeoutMs = 5000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = pids.filter(alive);
    if (left.length === 0 || Date.now() > deadline) return left;
    await sleep(100);
  }
}

/** The TCP listeners of these processes, as "address:port". */
export function listeners(pids: number[]): string[] {
  if (process.platform === 'darwin') {
    const out = spawnSync('/usr/sbin/lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(','), '-Fn'], { encoding: 'utf8' }).stdout ?? '';
    return [...new Set([...out.matchAll(/^n(.+)$/gm)].map((m) => m[1]!))].sort();
  }
  const inodes = new Set<string>();
  for (const pid of pids) {
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try {
          const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
          if (inode) inodes.add(inode);
        } catch {
          // Closed since.
        }
      }
    } catch {
      // Ended since.
    }
  }
  const found = new Set<string>();
  for (const table of ['tcp', 'tcp6']) {
    if (!existsSync(`/proc/net/${table}`)) continue;
    for (const line of readFileSync(`/proc/net/${table}`, 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      // The fields: number, local address, remote address, state (0A: listening), ..., inode.
      if (f[3] !== '0A' || !inodes.has(f[9]!)) continue;
      const [address, port] = f[1]!.split(':');
      const known: Record<string, string> = { '0100007F': '127.0.0.1', '00000000': '*', '00000000000000000000000001000000': '[::1]', '00000000000000000000000000000000': '*' };
      found.add(`${known[address!] ?? address}:${parseInt(port!, 16)}`);
    }
  }
  return [...found].sort();
}

/** A process's environment, as one text. */
export function environmentOf(pid: number): string {
  if (process.platform === 'linux') return readFileSync(`/proc/${pid}/environ`, 'utf8').replaceAll('\0', '\n');
  return spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
}

// ---- the folder -----------------------------------------------------------------------------------

/** Every path below `folder`, links not followed, without what is inside `skip`. */
export function walk(folder: string, skip: (path: string) => boolean = () => false): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(folder).sort();
  } catch {
    return out; // Gone since.
  }
  for (const name of names) {
    const path = join(folder, name);
    out.push(path);
    try {
      if (lstatSync(path).isDirectory() && !skip(path)) out.push(...walk(path, skip));
    } catch {
      // Gone since.
    }
  }
  return out;
}

/** What is in a folder, with kinds, modes, sizes and times of change: equal texts mean that nothing in it was touched. */
export function snapshot(folder: string): string {
  const one = (path: string) => {
    const s = lstatSync(path);
    return `${relative(folder, path) || '.'} ${s.mode.toString(8)} ${s.isDirectory() ? '-' : s.size} ${s.mtimeMs} ${s.ctimeMs} ${s.ino}`;
  };
  return [folder, ...walk(folder)].map(one).join('\n');
}

/** A plain file's bytes; null for anything else, and for a file that is gone since. */
export function contents(path: string): Buffer | null {
  try {
    return lstatSync(path).isFile() ? readFileSync(path) : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const isCluster = (path: string) => existsSync(join(path, 'PG_VERSION'));

/** The throwaway cluster's data directory in a demo's folder. */
export function clusterOf(folder: string): string {
  const found = walk(folder, isCluster).filter(isCluster);
  if (found.length !== 1) throw new Error(`Expected one Postgres data directory in ${folder}, found ${found.length}: ${walk(folder, isCluster).join(', ')}`);
  return found[0]!;
}

/** The lines of the cluster's postmaster.pid: process id, data directory, start, port, socket folder, listen address, ... */
export function postmaster(folder: string): { pid: number; port: string; socketFolder: string; listenAddress: string } {
  const lines = readFileSync(join(clusterOf(folder), 'postmaster.pid'), 'utf8').split('\n');
  return { pid: Number(lines[0]), port: lines[3]!.trim(), socketFolder: lines[4]!.trim(), listenAddress: lines[5]!.trim() };
}

/** Chopmark's data directory in a demo's folder, made by init. */
export function dataDirOf(folder: string): string {
  const found = walk(folder, isCluster).filter((path) => path.endsWith('/config.json') && readFileSync(path, 'utf8').includes('"readerUrl"'));
  if (found.length !== 1) throw new Error(`Expected one configuration of Chopmark in ${folder}, found ${found.length}: ${walk(folder, isCluster).join(', ')}`);
  return join(found[0]!, '..');
}

/** The demo's serve process. */
export function serveOf(folder: string): Process {
  const found = processesNaming(folder).filter((p) => / serve( |$)/.test(p.command));
  if (found.length !== 1) throw new Error(`Expected one serve on ${folder}, found: ${JSON.stringify(found)}`);
  return found[0]!;
}

/** The only folder in a demo's temporary folder. */
export function onlyFolder(g: Ground): string {
  const names = readdirSync(g.tmp);
  if (names.length !== 1) throw new Error(`Expected one folder in the temporary folder, found: ${JSON.stringify(names)}`);
  return join(g.tmp, names[0]!);
}

/** A session on the demo's database as Chopmark's reader, over its socket. */
export async function readerSession(folder: string): Promise<pg.Client> {
  const url: string = JSON.parse(readFileSync(join(dataDirOf(folder), 'config.json'), 'utf8')).readerUrl;
  const u = new URL(url.replace(/@\//, '@localhost/'));
  const client = new pg.Client({
    host: u.searchParams.get('host') ?? u.hostname,
    port: Number(u.searchParams.get('port') ?? u.port),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.slice(1)),
    types: textTypes,
  });
  client.on('error', () => {});
  await client.connect();
  return client;
}

/** Customer 1 as the database has it now. */
export async function customerOne(folder: string): Promise<{ plan: string | null; note: string | null }> {
  const db = await readerSession(folder);
  try {
    const result = await db.query('SELECT plan, note FROM public.customers WHERE id = 1');
    return result.rows[0];
  } finally {
    await db.end();
  }
}

// ---- starting --------------------------------------------------------------------------------------

/** The arguments every case gives but those about ports and about finding Postgres: the tests' own Postgres, and a port no other test has. */
export async function usual(): Promise<string[]> {
  return ['--pg-bin', PG_BIN, '--port', String(await freePort())];
}

/** Starts a demo and waits for its screen. */
export async function startDemo(g: Ground, args?: string[], options?: DemoOptions): Promise<{ run: DemoRun; screen: Screen }> {
  const run = g.start(args ?? (await usual()), options);
  return { run, screen: await screenOf(run) };
}

/** Listens on a port on one loopback address, or gives null when something else has it. */
export function hold(port: number, host: string): Promise<Server | null> {
  return new Promise((resolveHold) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', () => resolveHold(null));
    server.listen({ port, host, exclusive: true }, () => resolveHold(server));
  });
}

export const letGo = (server: Server): Promise<void> => new Promise((resolveClose) => server.close(() => resolveClose()));

/** The folder's real path, for a comparison with one a program printed (/tmp is a link on macOS). */
export const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

// ---- leftovers --------------------------------------------------------------------------------------

export interface Leftover {
  /** The demo's folder, still there. */
  folder: string;
  screen: Screen;
  /** The processes the demo had when it was killed, without itself. */
  processes: Process[];
  postgres: number;
  serve: number;
}

/** Starts a demo and kills it with SIGKILL, as a machine short of memory would: nothing cleans up. */
export async function killedDemo(g: Ground): Promise<Leftover> {
  const { run, screen } = await startDemo(g);
  const pid = await run.pid();
  const mine = processesOf(pid, screen.folder).filter((p) => p.pid !== pid);
  const left = { folder: screen.folder, screen, processes: mine, postgres: postmaster(screen.folder).pid, serve: serveOf(screen.folder).pid };
  await run.signal('SIGKILL');
  const { signal } = await run.finish();
  if (signal !== 9) throw new Error(`The demo did not end by SIGKILL: ${signal}`);
  return left;
}

/** Stops what a killed demo left running, by process id. */
export async function stopRest(left: Leftover): Promise<void> {
  kill(left.serve, 'SIGKILL');
  kill(left.postgres, 'SIGQUIT');
  const still = await stillAlive(left.processes.map((p) => p.pid), 10_000);
  if (still.length > 0) throw new Error(`Still running: ${still.join(', ')}`);
}
