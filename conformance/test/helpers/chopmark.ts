// Drives Chopmark only from outside: the command line, the HTTP review
// endpoints, the MCP endpoint, and the files it documents (the data directory
// and the MCP client configuration). The command under test is
// CHOPMARK_TEST_COMMAND (words separated by spaces) or, by default, the Rust
// release binary at target/release/chopmark, so the same tests can run
// against another build (for example the TypeScript prototype).

import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { freePort } from './ports.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function chopmarkCommand(): string[] {
  const custom = process.env.CHOPMARK_TEST_COMMAND;
  if (custom && custom.trim()) return custom.trim().split(/\s+/);
  return [join(ROOT, 'target', 'release', 'chopmark')];
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** With `noTerminal`, the command has no controlling terminal, also when the tests run in one. */
export function runCli(args: string[], options: { cwd: string; env?: Record<string, string>; input?: string; timeoutMs?: number; noTerminal?: boolean }): Promise<CliResult> {
  const [command, ...prefix] = chopmarkCommand();
  return new Promise((resolveRun, reject) => {
    const child = spawn(command!, [...prefix, ...args], {
      cwd: options.cwd,
      env: { ...cleanEnv(), ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: options.noTerminal === true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`chopmark ${args.join(' ')} did not finish in time.\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 90_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

export interface RunningCli {
  /** Resolves 'seen' once standard output holds `text`, or 'ended' when the command ended without it. */
  until(text: string): Promise<'seen' | 'ended'>;
  /** Types a line, as a person would, and leaves standard input open. */
  type(line: string): void;
  /** True once the command has ended. */
  ended(): boolean;
  /** Closes standard input and waits for the command to end. */
  finish(): Promise<CliResult>;
  /** Ends the process at once (SIGKILL). */
  kill(): void;
}

/**
 * Starts a command and keeps its standard input open, so that a test can act while the command
 * waits for an answer (runCli closes standard input at once). It is killed after `timeoutMs`.
 */
export function startCli(args: string[], options: { cwd: string; env?: Record<string, string>; timeoutMs?: number }): RunningCli {
  const [command, ...prefix] = chopmarkCommand();
  const child = spawn(command!, [...prefix, ...args], {
    cwd: options.cwd,
    env: { ...cleanEnv(), ...(options.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  servers.add(child);
  let stdout = '';
  let stderr = '';
  let result: CliResult | undefined;
  let failure: Error | undefined;
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  // A command that ended before it read its answer closes the pipe; its result says why it ended.
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => {
    failure = new Error(`chopmark ${args.join(' ')} did not finish in time.\n${stdout}\n${stderr}`);
    child.kill('SIGKILL');
  }, options.timeoutMs ?? 90_000);
  const over = new Promise<void>((resolveOver) => {
    child.on('error', (error) => {
      failure = error;
      clearTimeout(timer);
      servers.delete(child);
      resolveOver();
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      servers.delete(child);
      result = { code, stdout, stderr };
      resolveOver();
    });
  });
  return {
    until: async (text) => {
      for (;;) {
        if (stdout.includes(text)) return 'seen';
        if (failure) throw failure;
        if (result) return 'ended';
        await sleep(20);
      }
    },
    type: (line) => {
      child.stdin.write(`${line}\n`);
    },
    ended: () => result !== undefined || failure !== undefined,
    finish: async () => {
      child.stdin.end();
      await over;
      if (failure) throw failure;
      return result!;
    },
    kill: () => void child.kill('SIGKILL'),
  };
}

/** The environment without any CHOPMARK_* variables from the person running the tests. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) env[k] = v;
  return env;
}

const servers = new Set<ChildProcess>();
process.on('exit', () => {
  for (const child of servers) child.kill('SIGKILL');
});

export interface RunningServer {
  port: number;
  base: string;
  output(): string;
  stop(): Promise<void>;
  /** Ends the process at once (SIGKILL), as a crash would. */
  kill(): Promise<void>;
}

/** How many ports startServer picks, at most, when it picks the port itself. */
const PICKS = 5;

/**
 * Starts serve and waits for its ready line. With `port`, serve listens there. Without it, the
 * helper picks one with freePort. The pick and serve's bind are two steps. freePort keeps other
 * test files and the system away from the port in between (helpers/ports.ts), but a program
 * outside the tests can still take it. So when serve exits 1 saying that this very port is
 * already in use, and the data directory is as it was before serve started, the helper picks
 * again, at most PICKS times. Any other failure is the test's failure, as before. A taken port
 * after serve changed the data directory is one too, as a serve started again would start from
 * another state. Without `port`, the test reads the port from the result. With `port` (a port
 * from freePort written in the agent's settings, or a restart), the port stays reserved for the
 * test process, so nothing in the tests takes it between a stop and a start.
 */
export async function startServer(options: { cwd: string; dir: string; port?: number; env?: Record<string, string> }): Promise<RunningServer> {
  if (options.port !== undefined) return serveOn({ ...options, port: options.port });
  const taken: number[] = [];
  for (;;) {
    const port = await freePort();
    const before = dataDirState(options.dir);
    try {
      return await serveOn({ ...options, port });
    } catch (error) {
      const said = ((error as { output?: string }).output ?? '').replace(/\s+/g, ' ');
      const portTaken = (error as { code?: number | null }).code === 1 && new RegExp(`Port ${port} on (127\\.0\\.0\\.1|\\[::1\\]) is already in use\\.`).test(said) && !said.includes('Review page:');
      if (!portTaken || taken.length + 1 >= PICKS || dataDirState(options.dir) !== before) {
        if (taken.length > 0 && error instanceof Error) error.message += `\n(the ports picked before, ${taken.join(', ')}, were taken before serve could listen)`;
        throw error;
      }
      taken.push(port);
    }
  }
}

/** Every file under `dir` but serve.lock, with its size and time of change: what serve changed there. */
function dataDirState(dir: string): string {
  try {
    return (readdirSync(dir, { recursive: true }) as string[])
      .filter((name) => name !== 'serve.lock')
      .map((name) => [name, statSync(join(dir, name))] as const)
      .filter(([, stat]) => stat.isFile())
      .map(([name, stat]) => `${name} ${stat.size} ${stat.mtimeMs}`)
      .sort()
      .join('\n');
  } catch (error) {
    return `not read: ${(error as Error).message}`;
  }
}

async function serveOn(options: { cwd: string; dir: string; port: number; env?: Record<string, string> }): Promise<RunningServer> {
  const [command, ...prefix] = chopmarkCommand();
  const child = spawn(command!, [...prefix, 'serve', '--dir', options.dir, '--port', String(options.port)], {
    cwd: options.cwd,
    env: { ...cleanEnv(), ...(options.env ?? {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.add(child);
  let output = '';
  child.stdout!.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (output += d.toString()));
  // 'close', not 'exit', for a serve that ends before it is ready: the error then holds all it said.
  let ended: ((code: number | null) => void) | undefined;
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve did not start:\n${output}`)), 30_000);
    const check = () => {
      if (/Review page: \S+\n/.test(output)) {
        clearTimeout(timer);
        resolveReady();
      }
    };
    child.stdout!.on('data', check);
    ended = (code) => {
      clearTimeout(timer);
      servers.delete(child);
      reject(Object.assign(new Error(`serve exited with ${code}:\n${output}`), { code, output }));
    };
    child.once('close', ended);
  });
  child.off('close', ended!);
  // 'close', not 'exit': 'exit' can come before the last of the output has been read from the
  // pipes, and a test that reads output() after stop() must see all of it ("Stopping." too).
  const exited = new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
  return {
    port: options.port,
    base: `http://localhost:${options.port}`,
    output: () => output,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        await exited;
        clearTimeout(timer);
      } else {
        await exited;
      }
      servers.delete(child);
    },
    kill: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      } else {
        await exited;
      }
      servers.delete(child);
    },
  };
}

// ---- the agent: a real MCP client over HTTP ---------------------------------

export class ToolError extends Error {}

export class Agent {
  readonly client: Client;
  constructor(client: Client) {
    this.client = client;
  }

  async raw(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const result = (await this.client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    return { isError: Boolean(result.isError), text: result.content.map((c) => c.text).join('\n') };
  }

  /** Calls a tool and parses its JSON; throws ToolError with the message when the tool refuses. */
  async call<T = any>(name: string, args: Record<string, unknown>): Promise<T> {
    const { isError, text } = await this.raw(name, args);
    if (isError) throw new ToolError(text);
    return JSON.parse(text) as T;
  }

  async refusal(name: string, args: Record<string, unknown>): Promise<string> {
    const { isError, text } = await this.raw(name, args);
    if (!isError) throw new Error(`Expected ${name} to be refused, got: ${text.slice(0, 500)}`);
    return text;
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

export async function connectAgent(base: string, token: string, era: 'legacy' | 'auto' = 'legacy'): Promise<Agent> {
  const client = new Client({ name: 'chopmark-tests', version: '1.0.0' }, { versionNegotiation: { mode: era } });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return new Agent(client);
}

// ---- the person: HTTP like a browser, with cookies ---------------------------

export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

export function rawRequest(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<HttpResponse> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, setHost: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (text += d));
      res.on('end', () => resolveResponse({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#13;': '\r' };

/**
 * The text a browser reads from markup, as its parser would: a literal carriage return, alone
 * or before a line feed, becomes a line feed before anything else, and then the entities the
 * pages write are decoded (`&#13;` is how a page writes a carriage return that stays one).
 */
export function decodeHtml(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/&(amp|lt|gt|quot|#39|#13);/g, (e) => ENTITIES[e]!);
}

export class Browser {
  private readonly cookies = new Map<string, string>();
  readonly host: string;
  readonly origin: string;
  readonly port: number;
  /**
   * The private path prefix the review page gives a browser when it unlocks
   * ("/s/<segment>", design section 15.1, finding 6): every page that shows a
   * change lives under it. Empty for a build that has none.
   */
  prefix = '';

  constructor(port: number) {
    this.port = port;
    this.host = `localhost:${port}`;
    this.origin = `http://localhost:${port}`;
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** A path under this browser's private prefix. */
  path(p: string): string {
    return `${this.prefix}${p}`;
  }

  /** The cookie header this browser sends. */
  cookie(): string {
    return this.cookieHeader();
  }

  private remember(response: HttpResponse): void {
    const set = response.headers['set-cookie'];
    for (const line of Array.isArray(set) ? set : set ? [set] : []) {
      const [pair] = line.split(';');
      const i = pair!.indexOf('=');
      if (i > 0) this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<HttpResponse> {
    const response = await rawRequest(this.port, 'GET', path, { Host: this.host, Cookie: this.cookieHeader(), ...headers });
    this.remember(response);
    return response;
  }

  async post(path: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<HttpResponse> {
    const body = new URLSearchParams(form).toString();
    const response = await rawRequest(
      this.port,
      'POST',
      path,
      {
        Host: this.host,
        Origin: this.origin,
        Cookie: this.cookieHeader(),
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(body)),
        ...headers,
      },
      body,
    );
    this.remember(response);
    if (path === '/unlock' && response.status === 303) {
      const location = String(response.headers.location ?? '/');
      this.prefix = /^(\/s\/[^/]+)/.exec(location)?.[1] ?? '';
    }
    return response;
  }

  /**
   * Unlocks the review page as a person would: open it and, if it asks for the
   * passphrase before showing any change (design section 14), give it. A build
   * without that gate shows the changes at once, and nothing is sent.
   */
  async unlock(passphrase: string): Promise<void> {
    const page = await this.get('/');
    if (!/action="\/unlock"/.test(page.text)) return;
    const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)?.[1] ?? '');
    const response = await this.post('/unlock', { csrf, next: '/', passphrase });
    if (response.status !== 303) throw new Error(`Unlocking the review page gave ${response.status}: ${response.text}`);
    // post() kept the private prefix from the redirect.
  }

  /** A browser that has given the passphrase to the review page. */
  static async unlocked(port: number, passphrase: string): Promise<Browser> {
    const browser = new Browser(port);
    await browser.unlock(passphrase);
    return browser;
  }

  /**
   * Opens a change's page and returns its HTML and the form fields. `query` is added to
   * the address as it is, for example "?decide=reject" or "?page=2&cols=changed". The
   * decision bar holds a form, and so a digest, only in a mode: "?decide=approve" or
   * "?decide=reject" (design section 26.7); with no mode, `digest` is empty.
   */
  async open(id: string, query = ''): Promise<{ html: string; csrf: string; digest: string; status: number }> {
    const response = await this.get(this.path(`/changes/${id}${query}`));
    const csrf = /name="csrf" value="([^"]*)"/.exec(response.text)?.[1] ?? '';
    const digest = /name="digest" value="([^"]*)"/.exec(response.text)?.[1] ?? '';
    return { html: response.text, csrf: decodeHtml(csrf), digest: decodeHtml(digest), status: response.status };
  }

  /**
   * Approves or rejects as a person would: open the page in that mode of the decision bar
   * (design section 26.7: one form at a time), type the passphrase, press the button.
   * `extra` adds form fields, such as the message to the agent on a reject.
   */
  async decide(id: string, action: 'approve' | 'reject', passphrase: string, extra: Record<string, string> = {}): Promise<HttpResponse> {
    const page = await this.open(id, `?decide=${action}`);
    return this.post(this.path(`/changes/${id}/${action}`), { csrf: page.csrf, digest: page.digest, passphrase, ...extra });
  }

  async changeJson(id: string): Promise<any> {
    const response = await this.get(this.path(`/changes/${id}.json`));
    if (response.status !== 200) throw new Error(`GET ${this.path(`/changes/${id}.json`)} gave ${response.status}: ${response.text}`);
    return JSON.parse(response.text);
  }
}

export async function waitFor<T>(what: string, check: () => Promise<T | undefined | false>, timeoutMs = 20_000, intervalMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
