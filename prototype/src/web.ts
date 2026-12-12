// The HTTP server on the loopback address: the MCP endpoint for the agent and
// the review page for the person (design sections 3 and 6).
//
// Every request: Host must be on an exact allow-list (this blocks DNS
// rebinding), and Origin, when present, must be too. The MCP endpoint needs the
// bearer token. The page's POST routes need an Origin from the allow-list, the
// session cookie, the per-session anti-forgery token, and the passphrase, which
// is rate-limited. The agent token is refused on the page's POST routes.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import type { Config } from './config.js';
import { CSS_HASH, changePage, indexPage, messagePage } from './page.js';
import { AttemptLimiter, verifyPassphrase } from './passphrase.js';
import { Conflict, NotFound, type ChangeService } from './service.js';
import { isChangeId } from './store.js';

const MAX_MCP_BODY = 4 * 1024 * 1024;
const MAX_FORM_BODY = 16 * 1024;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 1000;

interface Session {
  csrf: string;
  createdAt: number;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'The request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export interface WebServer {
  port: number;
  close(): Promise<void>;
}

export interface WebOptions {
  port: number;
}

export async function startWebServer(config: Config, service: ChangeService, mcp: McpHttpHandler, options: WebOptions): Promise<WebServer> {
  const port = options.port;
  const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  const allowedOrigins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]);
  const cookieName = `chopmark_session_${port}`;
  const sessions = new Map<string, Session>();
  const limiter = new AttemptLimiter(config.limits.passphraseMaxFailures, config.limits.passphraseWindowSeconds * 1000);
  const database = config.database.label;

  function securityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'sha256-${CSS_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    );
  }

  function send(res: ServerResponse, status: number, contentType: string, body: string, extra: Record<string, string> = {}): void {
    res.statusCode = status;
    res.setHeader('Content-Type', contentType);
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
    res.end(body);
  }

  function sendPage(res: ServerResponse, status: number, body: string): void {
    send(res, status, 'text/html; charset=utf-8', body);
  }

  function sendText(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
    send(res, status, 'text/plain; charset=utf-8', message + '\n', extra);
  }

  function cookies(req: IncomingMessage): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
  }

  function existingSession(req: IncomingMessage): Session | null {
    const id = cookies(req).get(cookieName);
    if (!id) return null;
    const session = sessions.get(id);
    if (!session) return null;
    if (Date.now() - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(id);
      return null;
    }
    return session;
  }

  function sessionFor(req: IncomingMessage, res: ServerResponse): Session {
    const found = existingSession(req);
    if (found) return found;
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    const id = randomBytes(32).toString('base64url');
    const session = { csrf: randomBytes(32).toString('base64url'), createdAt: Date.now() };
    sessions.set(id, session);
    res.setHeader('Set-Cookie', `${cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/`);
    return session;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const auth = req.headers.authorization ?? '';
    const match = /^Bearer ([A-Za-z0-9_\-.~+/]+=*)$/.exec(auth);
    if (!match || !sameSecret(createHash('sha256').update(match[1]!, 'utf8').digest('hex'), config.tokenSha256)) {
      sendText(res, 401, 'A valid bearer token is required.', { 'WWW-Authenticate': 'Bearer' });
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const v of value) headers.append(name, v);
      else headers.set(name, value);
    }
    const method = req.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req, MAX_MCP_BODY);
    const request = new Request(url, { method, headers, body });
    const response = await mcp.fetch(request, { authInfo: { token: 'agent', clientId: 'agent', scopes: ['read', 'propose'] } });
    res.statusCode = response.status;
    response.headers.forEach((value, name) => res.setHeader(name, value));
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    res.on('close', () => {
      void reader.cancel().catch(() => {});
    });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  }

  async function decide(req: IncomingMessage, res: ServerResponse, id: string, action: 'approve' | 'reject'): Promise<void> {
    if (req.headers.authorization) throw new HttpError(403, 'The agent token cannot approve or reject changes.');
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) throw new HttpError(403, 'This form must be sent from the review page (Origin missing or not allowed).');
    const session = existingSession(req);
    const body = await readBody(req, MAX_FORM_BODY);
    const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded') throw new HttpError(415, 'Send the form as application/x-www-form-urlencoded.');
    const form = new URLSearchParams(body.toString('utf8'));
    const csrf = form.get('csrf') ?? '';
    if (!session || csrf.length === 0 || !sameSecret(csrf, session.csrf)) {
      throw new HttpError(403, 'The anti-forgery token is missing or wrong. Reload the review page and try again.');
    }
    const change = service.store.get(id);
    if (!change) throw new HttpError(404, 'No such change.');

    const wait = limiter.retryAfterSeconds();
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      sendPage(res, 429, changePage(service.view(change), { csrf: session.csrf, error: `Too many wrong passphrases. Try again in ${wait} seconds.` }));
      return;
    }
    const passphrase = form.get('passphrase') ?? '';
    if (!(await verifyPassphrase(passphrase, config.passphrase))) {
      limiter.recordFailure();
      sendPage(res, 401, changePage(service.view(change), { csrf: session.csrf, error: 'Wrong passphrase. Nothing was approved.' }));
      return;
    }
    const digest = form.get('digest') ?? '';
    try {
      if (action === 'approve') await service.approve(id, digest);
      else await service.reject(id, digest);
    } catch (error) {
      if (error instanceof Conflict) {
        const current = service.store.get(id) ?? change;
        sendPage(res, 409, changePage(service.view(current), { csrf: session.csrf, error: error.message }));
        return;
      }
      if (error instanceof NotFound) throw new HttpError(404, 'No such change.');
      throw error;
    }
    res.statusCode = 303;
    res.setHeader('Location', `/changes/${id}`);
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    securityHeaders(res);
    const host = req.headers.host ?? '';
    if (!allowedHosts.has(host)) {
      sendText(res, 403, 'Host not allowed.');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      sendText(res, 403, 'Origin not allowed.');
      return;
    }
    const url = new URL(req.url ?? '/', `http://${host}`);
    const method = req.method ?? 'GET';
    const path = url.pathname;

    if (path === '/mcp') {
      await handleMcp(req, res, url);
      return;
    }
    if (method === 'GET' && path === '/') {
      const session = sessionFor(req, res);
      void session;
      sendPage(res, 200, indexPage(database, service.store.list()));
      return;
    }
    const json = /^\/changes\/([0-9a-f-]{36})\.json$/.exec(path);
    if (method === 'GET' && json) {
      const change = isChangeId(json[1]) ? service.store.get(json[1]!) : null;
      if (!change) throw new HttpError(404, 'No such change.');
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify(service.view(change), null, 2) + '\n');
      return;
    }
    const detail = /^\/changes\/([0-9a-f-]{36})$/.exec(path);
    if (method === 'GET' && detail) {
      const change = isChangeId(detail[1]) ? service.store.get(detail[1]!) : null;
      if (!change) {
        sendPage(res, 404, messagePage(database, 'Not found', 'There is no change with this id.'));
        return;
      }
      const session = sessionFor(req, res);
      sendPage(res, 200, changePage(service.view(change), { csrf: session.csrf }));
      return;
    }
    const action = /^\/changes\/([0-9a-f-]{36})\/(approve|reject)$/.exec(path);
    if (action) {
      if (method !== 'POST') throw new HttpError(405, 'Use POST.');
      if (!isChangeId(action[1])) throw new HttpError(404, 'No such change.');
      await decide(req, res, action[1]!, action[2] as 'approve' | 'reject');
      return;
    }
    throw new HttpError(404, 'Not found.');
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Chopmark failed while handling this request.';
      if (!(error instanceof HttpError)) process.stderr.write(`chopmark: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      if (status === 405) res.setHeader('Allow', 'POST');
      sendText(res, status, message);
    });
  };

  const servers: Server[] = [];
  const primary = createServer(listener);
  await new Promise<void>((resolveListen, reject) => {
    primary.once('error', reject);
    primary.listen(port, '127.0.0.1', () => resolveListen());
  });
  servers.push(primary);
  // Browsers may try ::1 for "localhost" first; listen there too when the machine has IPv6.
  const secondary = createServer(listener);
  await new Promise<void>((resolveListen) => {
    secondary.once('error', () => resolveListen());
    secondary.listen(port, '::1', () => {
      servers.push(secondary);
      resolveListen();
    });
  });

  return {
    port,
    close: async () => {
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolveClose) => {
              server.close(() => resolveClose());
              server.closeAllConnections();
            }),
        ),
      );
    },
  };
}
