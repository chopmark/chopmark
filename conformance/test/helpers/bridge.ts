// The stdio bridge, `chopmark mcp` (rulings S1-1 to S1-11; engines/T13/RULINGS-T13.md), driven
// only from outside: it runs as a child process, the tests write MCP messages to its standard
// input and read its standard output line by line, and compare with what serve answers over HTTP
// to the same bytes.

import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { chopmarkCommand } from './chopmark.ts';
import { freePort } from './ports.ts';

/** Every sentence of the bridge, exactly (RULINGS-T13.md, sections 1 to 5). */
export const WORDS = {
  noToken:
    "chopmark mcp has no agent token, so it sent nothing to chopmark serve. Set CHOPMARK_AGENT_TOKEN to the agent token from chopmark init, or CHOPMARK_AGENT_TOKEN_FILE to the path of a file that holds it, in this MCP server's settings, then start the MCP client again.",
  twice: 'chopmark mcp was given both CHOPMARK_AGENT_TOKEN and CHOPMARK_AGENT_TOKEN_FILE, so it sent nothing to chopmark serve. Set only one of them, then start the MCP client again.',
  noFile: (path: string) =>
    `chopmark mcp could not read the file that CHOPMARK_AGENT_TOKEN_FILE names (${path}), so it sent nothing to chopmark serve. Check the path, and that this user may read the file, then start the MCP client again.`,
  badEnv: 'CHOPMARK_AGENT_TOKEN does not hold an agent token (one line of letters, digits and - _ . ~ + / =), so chopmark mcp sent nothing to chopmark serve. Set it to the agent token from chopmark init, then start the MCP client again.',
  badFile: (path: string) =>
    `The file that CHOPMARK_AGENT_TOKEN_FILE names (${path}) does not hold an agent token (one line of letters, digits and - _ . ~ + / =), so chopmark mcp sent nothing to chopmark serve. Put the agent token from chopmark init in it, then start the MCP client again.`,
  down: (url: string, serveCommand: string) =>
    `Nothing answers at ${url}, so chopmark serve is not running at that address, and this request was not sent. To start serve, run ${serveCommand} in a terminal, with the --dir you gave chopmark init if you gave one. If serve is running at another address, set CHOPMARK_MCP_URL to the address it prints under Agent. chopmark mcp tries again with the next request.`,
  token: (url: string) =>
    `chopmark serve at ${url} refused the agent token, so it did not carry out this request. The token chopmark mcp was given is not this installation's: it may be from an earlier chopmark init, since init --replace makes a new one. Give chopmark mcp the agent token from the latest chopmark init, then start the MCP client again.`,
  busy: (url: string) => `chopmark serve at ${url} is serving as many connections as it allows, so it did not take this request. Send it again in a few seconds.`,
  notServe: (url: string) =>
    `The answer from ${url} to this request is not one that chopmark serve's MCP endpoint gives, so chopmark mcp did not pass it on. If chopmark serve is not at that address, set CHOPMARK_MCP_URL to the address it prints under Agent. If it is, it may have carried the request out: if the request proposed a change, the person's review page shows whether it was recorded.`,
  cut: (url: string) =>
    `The connection to ${url} ended before a whole answer to this request arrived, so chopmark mcp has no answer to pass on. If chopmark serve is at that address, it may have carried the request out: if the request proposed a change, the person's review page shows whether it was recorded.`,
  bigRequest: 'This request is larger than 4 MiB, the most chopmark serve takes in one request, so chopmark mcp did not send it. Send a smaller request.',
  /** Usage errors (exit 2), the message after "chopmark: ". */
  usageToken:
    "chopmark mcp does not take the agent token as an argument: other programs on this machine can read a program's arguments. Set CHOPMARK_AGENT_TOKEN, or CHOPMARK_AGENT_TOKEN_FILE to the path of a file that holds it.",
  usageOther: 'chopmark mcp takes only --url <address>. What it was given is not repeated here, in case it is the agent token.',
  /** The refusal of an address at start (exit 1), joined as `unwrapped` joins it. */
  refused: (which: string, reason: string) =>
    `chopmark: chopmark mcp will not use ${which}: ${reason}. It talks only to chopmark serve on this machine, over http, at localhost, 127.0.0.1 or [::1], as in http://localhost:7420/mcp.`,
};

/** The one error code of the bridge's own answers. */
export const BRIDGE_CODE = -32000;

/** Serve's request limit, MAX_MCP_BODY. */
export const MAX_REQUEST = 4 * 1024 * 1024;

const bridges = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of bridges) child.kill('SIGKILL');
});

export interface Answer {
  line: string;
  message: any;
}

export interface Bridge {
  readonly pid: number;
  readonly child: ChildProcess;
  /** Writes one message and "\n": an object is JSON-encoded, a string or Buffer is written as it is. */
  send(message: unknown): void;
  /** Writes bytes as they are, with no line end added. */
  write(bytes: string | Buffer): boolean;
  /** The next answer whose id is `id` (deep equal, so 1 and "1" differ), in the order written. */
  answer(id: unknown, timeoutMs?: number): Promise<Answer>;
  /** Every complete line written so far. */
  lines(): string[];
  stdout(): string;
  stderr(): string;
  /** Ends standard input. */
  end(): void;
  /** Waits for the process to end. */
  exited(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  running(): boolean;
  /** Ends it (SIGKILL) when still running. */
  stop(): Promise<void>;
}

/**
 * Starts `chopmark mcp` with exactly `env` (and PATH, HOME, LANG from this process unless `env`
 * names them; no other CHOPMARK_* variable leaks in). `prefix` runs it under another program, such
 * as sandbox-exec.
 */
export function startBridge(options: { env: Record<string, string>; cwd: string; args?: string[]; prefix?: string[] }): Bridge {
  const [command, ...rest] = chopmarkCommand();
  const argv = [...(options.prefix ?? []), command!, ...rest, 'mcp', ...(options.args ?? [])];
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'HOME', 'LANG', 'TMPDIR']) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  Object.assign(env, options.env);
  const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  bridges.add(child);
  let out = '';
  let err = '';
  const claimed = new Set<number>();
  const waiters: (() => void)[] = [];
  const wake = () => waiters.splice(0).forEach((w) => w());
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => {
    out += d;
    wake();
  });
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (d: string) => (err += d));
  child.stdin!.on('error', () => {});
  let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
    child.once('close', (code, signal) => {
      exit = { code, signal };
      bridges.delete(child);
      wake();
      resolveExit(exit);
    }),
  );
  const complete = () => {
    const end = out.lastIndexOf('\n');
    return end < 0 ? [] : out.slice(0, end).split('\n');
  };
  const bridge: Bridge = {
    pid: child.pid!,
    child,
    send(message) {
      const text = typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message);
      child.stdin!.write(text);
      child.stdin!.write('\n');
    },
    write(bytes) {
      return child.stdin!.write(bytes);
    },
    async answer(id, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const all = complete();
        for (let i = 0; i < all.length; i++) {
          if (claimed.has(i)) continue;
          let message: any;
          try {
            message = JSON.parse(all[i]!);
          } catch {
            continue;
          }
          if (message && typeof message === 'object' && 'id' in message && JSON.stringify(message.id) === JSON.stringify(id ?? null)) {
            claimed.add(i);
            return { line: all[i]!, message };
          }
        }
        if (exit) throw new Error(`chopmark mcp ended (${JSON.stringify(exit)}) with no answer for id ${JSON.stringify(id)}.\nstdout:\n${out}\nstderr:\n${err}`);
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`No answer for id ${JSON.stringify(id)} within ${timeoutMs} ms.\nstdout:\n${out}\nstderr:\n${err}`);
        await new Promise<void>((r) => {
          const timer = setTimeout(r, Math.min(left, 200));
          waiters.push(() => {
            clearTimeout(timer);
            r();
          });
        });
      }
    },
    lines: complete,
    stdout: () => out,
    stderr: () => err,
    end() {
      child.stdin!.end();
    },
    async exited(timeoutMs = 15_000) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`chopmark mcp did not end within ${timeoutMs} ms.\nstdout:\n${out}\nstderr:\n${err}`)), timeoutMs);
      });
      try {
        return await Promise.race([closed, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    running: () => exit === null,
    async stop() {
      if (exit === null) child.kill('SIGKILL');
      await closed;
    },
  };
  return bridge;
}

/**
 * Ruling S1-6: standard output holds protocol messages and nothing else, one per line. Each line is
 * one JSON-RPC answer (an object with "jsonrpc": "2.0", an "id" member, and exactly one of
 * "result" and "error"); the output is empty or ends with "\n"; no line is blank.
 */
export function assertProtocolOnly(bridge: Bridge, what: string): void {
  const out = bridge.stdout();
  if (out === '') return;
  assert.ok(out.endsWith('\n'), `${what}: standard output does not end with a line end: ${JSON.stringify(out.slice(-200))}`);
  for (const line of out.slice(0, -1).split('\n')) {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      assert.fail(`${what}: a line on standard output is not a JSON message (S1-6): ${JSON.stringify(line.slice(0, 300))}`);
    }
    assert.ok(message !== null && typeof message === 'object' && !Array.isArray(message), `${what}: a line is not one JSON object: ${line.slice(0, 300)}`);
    assert.equal(message.jsonrpc, '2.0', `${what}: ${line.slice(0, 300)}`);
    assert.ok('id' in message, `${what}: a line with no id: ${line.slice(0, 300)}`);
    assert.equal(Number('result' in message) + Number('error' in message), 1, `${what}: not one answer: ${line.slice(0, 300)}`);
  }
}

/** The token never appears on standard output, standard error or in the arguments of the bridge (S1-2). */
export function assertTokenNowhere(bridge: Bridge, token: string, what: string): void {
  assert.ok(!bridge.stdout().includes(token), `${what}: the token is on standard output`);
  assert.ok(!bridge.stderr().includes(token), `${what}: the token is on standard error`);
}

/** The bridge's arguments, and those of any process it started, as `ps` shows them. */
export function argumentsOf(pid: number): { own: string; children: string[] } {
  const own = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  const kids = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
  const children = kids.map((k) => spawnSync('ps', ['-o', 'args=', '-p', k], { encoding: 'utf8' }).stdout.trim());
  return { own, children };
}

/** Standard error has no control character but the line end (serve's filter, S1-6). */
export function assertFiltered(text: string, what: string): void {
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/u.exec(text);
  assert.equal(bad, null, `${what}: standard error holds ${JSON.stringify(bad?.[0])} unfiltered: ${JSON.stringify(text.slice(0, 400))}`);
}

/** One of the bridge's own errors: exactly these fields (RULINGS-T13.md, section 5). */
export function assertBridgeError(answer: Answer, id: unknown, sentence: string, what: string): void {
  assert.deepEqual(answer.message, { jsonrpc: '2.0', id: id ?? null, error: { code: BRIDGE_CODE, message: sentence } }, `${what}: ${answer.line}`);
}

// ---- the same bytes over HTTP ------------------------------------------------------------------

/** What a client of the 2026-07-28 era mirrors from the body into headers, as the bridge must. */
export function mirrored(body: string): Record<string, string> {
  let message: any;
  try {
    message = JSON.parse(body);
  } catch {
    return {};
  }
  const version = message?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (typeof version !== 'string') return {};
  const encode = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?base64?${Buffer.from(v, 'utf8').toString('base64')}?=`);
  const headers: Record<string, string> = { 'MCP-Protocol-Version': encode(version) };
  if (typeof message.method === 'string') headers['Mcp-Method'] = encode(message.method);
  if (message.method === 'tools/call' && typeof message.params?.name === 'string') headers['Mcp-Name'] = encode(message.params.name);
  return headers;
}

export interface HttpAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** POSTs `body` to serve's /mcp as the bridge must (RULINGS-T13.md, section 4). */
export function httpMcp(port: number, token: string, body: string | Buffer, extra: Record<string, string> = {}): Promise<HttpAnswer> {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
  return new Promise((resolveAnswer, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        setHost: false,
        headers: {
          Host: `localhost:${port}`,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': String(bytes.length),
          ...mirrored(bytes.toString('utf8')),
          ...extra,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on('data', (d: Buffer) => parts.push(d));
        res.on('end', () => resolveAnswer({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(parts).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end(bytes);
  });
}

/** The same message through the bridge and over HTTP: the bridge's line and serve's body. */
export async function both(bridge: Bridge, port: number, token: string, message: any, id: unknown = message.id): Promise<{ bridge: Answer; http: HttpAnswer }> {
  const body: string | Buffer = typeof message === 'string' || Buffer.isBuffer(message) ? message : JSON.stringify(message);
  const http = await httpMcp(port, token, body);
  bridge.send(body);
  return { bridge: await bridge.answer(id), http };
}

/** Ruling S1-4: the bridge's line is serve's body, byte for byte. */
export async function assertSame(bridge: Bridge, port: number, token: string, message: any, what: string, id?: unknown): Promise<Answer> {
  const got = await both(bridge, port, token, message, id === undefined ? (typeof message === 'string' || Buffer.isBuffer(message) ? null : message.id) : id);
  assert.equal(got.bridge.line, got.http.text, `${what}: the answer through the bridge is not serve's answer over HTTP (status ${got.http.status})`);
  return got.bridge;
}

// ---- a port that records who connects ----------------------------------------------------------

export interface Watched {
  port: number;
  /** Connections accepted so far, with the bytes each sent. */
  connections: { from: string; bytes: Buffer }[];
  close(): Promise<void>;
}

/**
 * Listens on `host` (and on `alsoHost` with the same port, when the machine has that address) and
 * records every connection and what it sends; answers with `reply` when given (bytes written once
 * the request's head has arrived), else never answers.
 */
export async function watchPort(options: { host?: string; port?: number; alsoHost?: string; reply?: (request: Buffer, socket: Socket) => void } = {}): Promise<Watched> {
  const connections: { from: string; bytes: Buffer }[] = [];
  const sockets = new Set<Socket>();
  const make = () =>
    createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      const entry = { from: `${socket.remoteAddress}:${socket.remotePort}`, bytes: Buffer.alloc(0) };
      connections.push(entry);
      let answered = false;
      socket.on('data', (d: Buffer) => {
        entry.bytes = Buffer.concat([entry.bytes, d]);
        if (options.reply && !answered && requestComplete(entry.bytes)) {
          answered = true;
          options.reply(entry.bytes, socket);
        }
      });
      socket.on('error', () => {});
    });
  const listen = (server: Server, port: number, host: string) =>
    new Promise<NodeJS.ErrnoException | null>((resolveListen) => {
      server.once('error', resolveListen);
      server.listen(port, host, () => {
        server.off('error', resolveListen);
        resolveListen(null);
      });
    });
  // With alsoHost, the port must be free on both hosts. One the system picks (port 0) is free on
  // the first host only: another program can hold it on the second, and that host would then not
  // be watched. So the port comes from freePort, which checks both hosts and keeps other test
  // files away from it (helpers/ports.ts). When a host still says the port is in use, the helper
  // picks again, at most five times, and only then.
  const picked = options.port === undefined && options.alsoHost !== undefined;
  const servers: Server[] = [];
  for (let pick = 1; ; pick++) {
    const first = make();
    const failed = await listen(first, picked ? await freePort() : (options.port ?? 0), options.host ?? '127.0.0.1');
    if (failed) {
      if (picked && failed.code === 'EADDRINUSE' && pick < 5) continue;
      throw failed;
    }
    servers.push(first);
    const address = first.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    if (options.alsoHost) {
      const second = make();
      const failedToo = await listen(second, port, options.alsoHost);
      if (!failedToo) servers.push(second);
      else if (failedToo.code === 'EADDRINUSE') {
        await new Promise<void>((r) => first.close(() => r()));
        servers.length = 0;
        if (picked && pick < 5) continue;
        throw failedToo;
      }
      // Any other failure: the machine has no such address (no IPv6), and only `host` is watched.
    }
    return {
      port,
      connections,
      close: async () => {
        for (const s of sockets) s.destroy();
        await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
      },
    };
  }
}

/** Whether `bytes` hold a whole HTTP request: the head and as many body bytes as Content-Length says. */
export function requestComplete(bytes: Buffer): boolean {
  const end = bytes.indexOf('\r\n\r\n');
  if (end < 0) return false;
  const head = bytes.subarray(0, end).toString('latin1');
  const length = /\r\ncontent-length:\s*(\d+)/i.exec(head);
  return bytes.length - (end + 4) >= (length ? Number(length[1]) : 0);
}

/** An answer as serve writes one: status, JSON body, Content-Length. */
export function jsonAnswer(socket: Socket, status: number, body: string, extra = ''): void {
  socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n${extra}\r\n${body}`);
}

// ---- the process, from outside ------------------------------------------------------------------

/** The bridge's resident size in KiB (`ps`), or 0 once it has ended. */
export function rssKiB(pid: number): number {
  const r = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' });
  return Number(r.stdout.trim() || '0');
}

/** Makes a named pipe (FIFO) at `path`. */
export function makeFifo(path: string): void {
  const r = spawnSync('mkfifo', [path], { encoding: 'utf8' });
  assert.equal(r.status, 0, `mkfifo ${path}: ${r.stderr}`);
}

/**
 * Whether some process has the FIFO at `path` open for reading, or is waiting in a blocking open
 * of it: an open for writing that does not wait succeeds only then (ENXIO otherwise). An open that
 * succeeds here also lets a waiting reader go on, so the bridge is never left hanging.
 */
export function fifoOpenedForReading(path: string): boolean {
  try {
    const fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENXIO') return false;
    throw error;
  }
}

/** What `lsof` lists for a process: its files (paths) and its TCP connections ("host:port->host:port"). */
export function lsof(pid: number): { files: { fd: string; name: string }[]; tcp: string[] } | null {
  const r = spawnSync('lsof', ['-n', '-P', '-p', String(pid), '-F', 'ftn'], { encoding: 'utf8' });
  if (r.error || (r.status !== 0 && !r.stdout)) return null;
  const files: { fd: string; name: string }[] = [];
  const tcp: string[] = [];
  let fd = '';
  let type = '';
  for (const line of r.stdout.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'f') fd = value;
    else if (tag === 't') type = value;
    else if (tag === 'n') {
      if (type === 'IPv4' || type === 'IPv6') tcp.push(value);
      else files.push({ fd, name: value });
    }
  }
  return { files, tcp };
}

/** The settings an MCP client is given for the bridge (interface section 3). */
export function bridgeEnv(port: number, token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { CHOPMARK_AGENT_TOKEN: token, CHOPMARK_MCP_URL: `http://localhost:${port}/mcp`, CHOPMARK_INVOKED_AS: 'chopmark', ...extra };
}

/** An initialize request of the 2025 revisions. */
export function initialize(id: unknown, protocolVersion = '2025-06-18'): any {
  return { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'chopmark-bridge-tests', version: '1.0.0' } } };
}

/** `_meta` of a request of the 2026-07-28 revision. */
export const MODERN_META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'chopmark-bridge-tests', version: '1.0.0' } };

/** A tools/call request; `modern` adds the 2026 era's _meta. */
export function call(id: unknown, name: string, args: Record<string, unknown> = {}, modern = false): any {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(modern ? { _meta: MODERN_META } : {}) } };
}
