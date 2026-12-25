// A fake MySQL server that another operating-system user serves, and init run in a terminal, for
// init's first contact with a socket (socket-first-contact.test.ts).
//
// The other user is `nobody`, reached with `sudo -n`, which never asks for a password: it works on
// CI's Linux runners. Where it does not work, `otherUser` gives the reason, and the case skips.
// The process that runs as `nobody` only listens on the socket and passes the bytes on to the fake
// in this process, so it needs no file of the repository and the fake records all that init sent.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chopmarkCommand, waitFor, type CliResult } from '../../helpers/chopmark.ts';
import { FakeMysql, type FakeLogin } from './fake-mysql.ts';

const NAME = 'nobody';

const RELAY = `
const net = require('node:net');
const [path, port] = process.argv.slice(-2);
net.createServer((c) => {
  const up = net.connect(Number(port), '127.0.0.1');
  c.pipe(up).pipe(c);
  c.on('error', () => up.destroy());
  up.on('error', () => c.destroy());
}).listen({ path, readableAll: true, writableAll: true }, () => console.log('listening'));
process.stdin.on('end', () => process.exit(0)).resume();
`;

export interface OtherUser {
  name: string;
  uid: number;
}

/** The other user, or why a listener cannot run as one here. */
export function otherUser(): OtherUser | string {
  const sudo = spawnSync('sudo', ['-n', '-u', NAME, 'true'], { stdio: 'ignore' });
  if (sudo.status !== 0) return `needs a listener that runs as another user, and "sudo -n -u ${NAME} true" does not work here`;
  if (spawnSync('python3', ['-c', 'import pty'], { stdio: 'ignore' }).status !== 0) return 'needs python3, which gives init a terminal';
  const uid = Number(execFileSync('id', ['-u', NAME], { encoding: 'utf8' }).trim());
  if (uid === process.getuid!()) return `the tests already run as ${NAME}`;
  return { name: NAME, uid };
}

/** Runs `run` with a fake MySQL whose socket is served by a process of the other user. */
export async function withOtherUsersFake<T>(login: FakeLogin, run: (fake: FakeMysql, socketPath: string) => Promise<T>): Promise<T> {
  // In /tmp, since the other user cannot enter the test's private temporary folder.
  const dir = mkdtempSync('/tmp/chopmark-test-');
  chmodSync(dir, 0o1777);
  const socketPath = join(dir, 'mysql.sock');
  const fake = new FakeMysql(login);
  const port = await fake.start();
  const relay = spawn('sudo', ['-n', '-u', NAME, process.execPath, '-e', RELAY, '--', socketPath, String(port)], { cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise<void>((resolveEnd) => {
    relay.on('error', () => resolveEnd());
    relay.on('close', () => resolveEnd());
  });
  let said = '';
  relay.stdout.on('data', (d: Buffer) => (said += d.toString()));
  relay.stderr.on('data', (d: Buffer) => (said += d.toString()));
  relay.stdin.on('error', () => {});
  try {
    await waitFor(`the listener of ${NAME}`, async () => {
      if (relay.exitCode !== null) throw new Error(`the listener of ${NAME} ended: ${said}`);
      return said.includes('listening') ? true : undefined;
    });
    return await run(fake, socketPath);
  } finally {
    // The end of its input ends the relay: this process may not signal another user's.
    relay.stdin.end();
    await ended;
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Waits until every connection the fake saw is closed, so that all that was sent on it is recorded. */
export async function settled(fake: FakeMysql): Promise<void> {
  await waitFor('the connections to the fake to close', async () => {
    const seen = fake.connections;
    await new Promise((r) => setTimeout(r, 150));
    return fake.connections === seen && fake.events.filter((e) => e === 'closed').length === seen ? true : undefined;
  });
}

// Not pty.spawn: on macOS it does not end when the command does. The first argument holds the
// options of startInTerminal, as JSON; the rest is the command. The command starts only once what
// is typed ahead waits in the terminal.
const TERMINAL = `
import json, os, pty, select, sys
options = json.loads(sys.argv[1])
command = sys.argv[2:]
wait, go = os.pipe()
if options.get('controlling', True):
    pid, terminal = pty.fork()
else:
    terminal, side = pty.openpty()
    pid = os.fork()
    if pid == 0:
        # A session of its own, which has no controlling terminal: the open one is not made it.
        os.setsid()
        for fd in (0, 1, 2):
            os.dup2(side, fd)
        os.close(side)
        os.close(terminal)
    else:
        os.close(side)
if pid == 0:
    if options.get('outputTo'):
        os.dup2(os.open(options['outputTo'], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 1)
    if options.get('piped') is not None:
        read, write = os.pipe()
        os.write(write, options['piped'].encode())
        os.close(write)
        os.dup2(read, 0)
    os.read(wait, 1)
    os.execvp(command[0], command)
os.write(terminal, options.get('typedAhead', '').encode())
os.write(go, b'.')
inputs = [terminal, 0]
status = None
while True:
    ready = select.select(inputs, [], [], 0.1)[0]
    if terminal in ready:
        try:
            data = os.read(terminal, 65536)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)
    elif status is not None:
        break
    if 0 in ready:
        typed = os.read(0, 4096)
        if typed:
            os.write(terminal, typed)
        else:
            inputs.remove(0)
    if status is None:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
if status is None:
    status = os.waitpid(pid, 0)[1]
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 99)
`;

export interface TerminalRun {
  /** All that was shown so far, as one text with each line break and indent made one space. */
  shown(): string;
  ended(): boolean;
  type(line: string): void;
  /** Waits for the command to end. Both streams go to the terminal: stdout holds all, stderr nothing. */
  finish(): Promise<CliResult>;
}

export interface TerminalOptions {
  /** Typed before the command starts, so before it can ask anything. */
  typedAhead?: string;
  /** Standard output goes to this file, not to the terminal. */
  outputTo?: string;
  /** Standard input is a pipe that holds this text, then ends; the terminal is still there. */
  piped?: string;
  /** False: the terminal is standard input and output, but not the controlling terminal. */
  controlling?: boolean;
}

/** Starts chopmark with a terminal as its standard input and output, and as its controlling terminal. */
export function startInTerminal(args: string[], options: { cwd: string; env: Record<string, string>; timeoutMs?: number; terminal?: TerminalOptions }): TerminalRun {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) env[k] = v;
  const child = spawn('python3', ['-c', TERMINAL, JSON.stringify(options.terminal ?? {}), ...chopmarkCommand(), ...args], { cwd: options.cwd, env: { ...env, NO_COLOR: '1', ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let result: CliResult | undefined;
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 60_000);
  const over = new Promise<void>((resolveOver) =>
    child.on('close', (code) => {
      clearTimeout(timer);
      result = { code, stdout: output, stderr: '' };
      resolveOver();
    }),
  );
  return {
    shown: () => output.replace(/\r/g, '').replace(/\n */g, ' '),
    ended: () => result !== undefined,
    type: (line) => child.stdin.write(`${line}\n`),
    finish: async () => {
      await over;
      child.stdin.end();
      return result!;
    },
  };
}
