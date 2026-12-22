// A small fake MySQL server that misbehaves on purpose, for testing how Chopmark's MySQL
// client logs in and reads replies (engines plan, sections 6.4, 6.11 and 8.2 MY-LOGIN-*). It
// speaks just enough of the protocol: the Handshake v10 packet (with a chosen default login
// plugin and nonce), the client's SSL request (declined, or accepted with a given
// certificate), the client's handshake response, the login behaviours below, and replies to
// the first statements. It records what the client did, in order, so a test can see whether
// a password, a scramble or anything at all was sent.
//
// It listens on 127.0.0.1 (a random port) or on a Unix socket path.
//
// Login behaviours (what the server does with the client's handshake response):
//   fast-ok           caching_sha2_password: "fast authentication succeeded", then OK. A real
//                     server would check the scramble first; a fake need not, which is the
//                     point: no MySQL login proves the server knows the password.
//   full-auth         caching_sha2_password: "perform full authentication", then records what
//                     the client sends (the password in clear, or a request for the RSA key).
//   switch-clear      an authentication switch to mysql_clear_password.
//   switch-native     an authentication switch to mysql_native_password.
//   native-default    the handshake names mysql_native_password as the default plugin; a
//                     response for another plugin gets a switch to mysql_native_password.
// After a login that "succeeds", statements are answered by `afterLogin`:
//   error             an ERR packet ("the fake server ends here"), then the connection closes.
//   local-infile      a LOCAL INFILE request for `infilePath` (default /etc/passwd).
//   huge-packet       a packet header claiming 0xFFFFFF bytes (a 16 MiB chain follows), then
//                     data a chunk at a time while the client keeps reading, up to `hugeBytes`.
// `extraBeforeTls`: bytes written right after the handshake packet, before the client's SSL
// request (a server, or a machine in between, injecting data in the clear).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { Duplex } from 'node:stream';
import { frame, packets, readLenenc } from './proxy.ts';

export type FakeLogin = 'fast-ok' | 'full-auth' | 'switch-clear' | 'switch-native' | 'native-default';
export type FakeAfterLogin = 'error' | 'local-infile' | 'huge-packet';

export interface FakeMysqlOptions {
  /** Accept the client's SSL request with this certificate (PEM file paths); otherwise TLS is not offered. */
  tls?: { cert: string; key: string };
  /** Listen on this Unix socket path instead of 127.0.0.1. */
  socketPath?: string;
  afterLogin?: FakeAfterLogin;
  infilePath?: string;
  /** For huge-packet: how many bytes to send at most (default 64 MiB). */
  hugeBytes?: number;
  extraBeforeTls?: Buffer;
  /**
   * Which statement after the login gets the `afterLogin` behaviour (default 1, the first).
   * The ones before it are answered as a server would: `SELECT CONNECTION_ID()` with one row
   * holding the handshake's thread id, anything else with an OK packet.
   */
  atQuery?: number;
  /** The server version the handshake gives (default 26.10.0-fake). */
  version?: string;
}

const CLIENT_LONG_PASSWORD = 0x1;
const CLIENT_FOUND_ROWS = 0x2;
const CLIENT_LONG_FLAG = 0x4;
const CLIENT_CONNECT_WITH_DB = 0x8;
export const CLIENT_LOCAL_FILES = 0x80;
const CLIENT_PROTOCOL_41 = 0x200;
const CLIENT_SSL = 0x800;
const CLIENT_TRANSACTIONS = 0x2000;
const CLIENT_SECURE_CONNECTION = 0x8000;
export const CLIENT_MULTI_STATEMENTS = 0x10000;
const CLIENT_MULTI_RESULTS = 0x20000;
const CLIENT_PLUGIN_AUTH = 0x80000;
const CLIENT_CONNECT_ATTRS = 0x100000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA = 0x200000;
const CLIENT_DEPRECATE_EOF = 0x1000000;

export interface HandshakeResponse {
  flags: number;
  user: string;
  authResponse: Buffer;
  database: string | null;
  plugin: string | null;
}

export class FakeMysql {
  private server: Server | null = null;
  private readonly sockets = new Set<Duplex>();
  port = 0;
  /**
   * What happened, in order: "connected", "ssl request", "tls", "handshake response",
   * "auth data <hex>", "clear password", "public key request", "auth switch response",
   * "query <text>", "local infile data <n> bytes", "quit", "command <hex>", "closed".
   */
  readonly events: string[] = [];
  /** Every handshake response the clients sent, parsed. */
  readonly responses: HandshakeResponse[] = [];
  /** Passwords received in clear (full authentication, or a clear-password switch). */
  readonly clearPasswords: string[] = [];
  /** Connections accepted, whether or not anything was sent on them. */
  connections = 0;
  /** Bytes of the huge packet the client was sent before it closed the connection. */
  hugeBytesSent = 0;
  private readonly login: FakeLogin;
  private readonly options: FakeMysqlOptions;

  constructor(login: FakeLogin, options: FakeMysqlOptions = {}) {
    this.login = login;
    this.options = options;
  }

  async start(): Promise<number> {
    this.server = createServer((socket) => this.accept(socket));
    if (this.options.socketPath) {
      if (existsSync(this.options.socketPath)) unlinkSync(this.options.socketPath);
      await new Promise<void>((resolveListen) => this.server!.listen(this.options.socketPath!, () => resolveListen()));
      return 0;
    }
    await new Promise<void>((resolveListen) => this.server!.listen(0, '127.0.0.1', () => resolveListen()));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
    if (this.options.socketPath && existsSync(this.options.socketPath)) unlinkSync(this.options.socketPath);
  }

  /** The events after the connection was accepted, other than its closing. */
  afterConnect(): string[] {
    return this.events.filter((e) => e !== 'connected' && e !== 'closed');
  }

  private handshake(nonce: Buffer): Buffer {
    let flags =
      CLIENT_LONG_PASSWORD | CLIENT_FOUND_ROWS | CLIENT_LONG_FLAG | CLIENT_CONNECT_WITH_DB | CLIENT_LOCAL_FILES | CLIENT_PROTOCOL_41 |
      CLIENT_TRANSACTIONS | CLIENT_SECURE_CONNECTION | CLIENT_MULTI_STATEMENTS | CLIENT_MULTI_RESULTS | CLIENT_PLUGIN_AUTH |
      CLIENT_CONNECT_ATTRS | CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA | CLIENT_DEPRECATE_EOF;
    if (this.options.tls) flags |= CLIENT_SSL;
    const plugin = this.login === 'native-default' ? 'mysql_native_password' : 'caching_sha2_password';
    const head = Buffer.alloc(4);
    head.writeUInt32LE(THREAD_ID, 0);
    const lower = Buffer.alloc(2);
    lower.writeUInt16LE(flags & 0xffff, 0);
    const status = Buffer.alloc(2);
    status.writeUInt16LE(0x0002, 0);
    const upper = Buffer.alloc(2);
    upper.writeUInt16LE((flags >>> 16) & 0xffff, 0);
    return Buffer.concat([
      Buffer.from([0x0a]),
      Buffer.from(`${this.options.version ?? '26.10.0-fake'}\0`, 'latin1'),
      head,
      nonce.subarray(0, 8),
      Buffer.from([0x00]),
      lower,
      Buffer.from([0xff]),
      status,
      upper,
      Buffer.from([21]),
      Buffer.alloc(10),
      nonce.subarray(8, 20),
      Buffer.from([0x00]),
      Buffer.from(`${plugin}\0`, 'latin1'),
    ]);
  }

  private accept(socket: Socket): void {
    this.connections++;
    this.events.push('connected');
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      this.events.push('closed');
      this.sockets.delete(socket);
    });
    const nonce = randomBytes(20).map((b) => (b === 0 ? 1 : b) & 0x7f || 1);
    const first = this.handshake(nonce);
    socket.write(this.options.extraBeforeTls ? Buffer.concat([frame(0, first), this.options.extraBeforeTls]) : frame(0, first));
    this.converse(socket, nonce, false);
  }

  /** The conversation after the handshake packet, on a plain or an encrypted stream. */
  private converse(stream: Duplex, nonce: Buffer, encrypted: boolean): void {
    let buffer = Buffer.alloc(0);
    let queries = 0;
    let state: 'response' | 'auth-more' | 'switch' | 'ready' | 'infile' | 'done' = 'response';
    const write = (seq: number, payload: Buffer) => {
      if (!stream.destroyed) stream.write(frame(seq, payload));
    };
    const finish = () => {
      state = 'done';
      stream.end();
    };
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 4) return;
        const length = buffer.readUIntLE(0, 3);
        if (buffer.length < 4 + length) return;
        const seq = buffer[3]!;
        const payload = buffer.subarray(4, 4 + length);
        buffer = buffer.subarray(4 + length);
        if (state === 'done') {
          this.events.push(`after the end ${payload.length} bytes`);
          continue;
        }
        if (state === 'response') {
          const flags = payload.readUInt32LE(0);
          if (payload.length === 32 && (flags & CLIENT_SSL) !== 0) {
            this.events.push('ssl request');
            if (!this.options.tls || encrypted) {
              finish();
              return;
            }
            stream.removeListener('data', onData);
            // A MySQL client starts TLS right after its SSL request, without waiting for an
            // answer, so the start of its TLS hello may already be in `buffer`. The TLS side
            // reads from a stream that begins with those bytes.
            const inner = new Duplex({
              read() {},
              write(chunk: Buffer, _encoding, callback) {
                stream.write(chunk, callback);
              },
              final(callback) {
                stream.end();
                callback();
              },
              destroy(error, callback) {
                stream.destroy();
                callback(error);
              },
            });
            if (buffer.length > 0) inner.push(buffer);
            buffer = Buffer.alloc(0);
            stream.on('data', (c: Buffer) => inner.push(c));
            stream.on('end', () => inner.push(null));
            const secure = new TLSSocket(inner as unknown as Socket, {
              isServer: true,
              secureContext: createSecureContext({ cert: readFileSync(this.options.tls.cert), key: readFileSync(this.options.tls.key) }),
            });
            secure.on('error', () => {});
            secure.once('secure', () => this.events.push('tls'));
            this.sockets.add(secure);
            this.converse(secure, nonce, true);
            return;
          }
          const response = parseHandshakeResponse(payload);
          this.responses.push(response);
          this.events.push('handshake response');
          state = this.answerResponse(response, seq, write, finish);
          continue;
        }
        if (state === 'auth-more') {
          if (payload.length === 1 && payload[0] === 0x02) {
            this.events.push('public key request');
            write(seq + 1, packets.err(1045, '28000', 'Access denied (fake server: no key is given)'));
            finish();
            return;
          }
          const text = payload.subarray(0, payload.indexOf(0) >= 0 ? payload.indexOf(0) : payload.length).toString('utf8');
          this.events.push('clear password');
          this.clearPasswords.push(text);
          write(seq + 1, packets.err(1045, '28000', 'Access denied (fake server ends here)'));
          finish();
          return;
        }
        if (state === 'switch') {
          this.events.push('auth switch response');
          if (this.login === 'switch-clear') this.clearPasswords.push(payload.subarray(0, payload.indexOf(0) >= 0 ? payload.indexOf(0) : payload.length).toString('utf8'));
          write(seq + 1, packets.err(1045, '28000', 'Access denied (fake server ends here)'));
          finish();
          return;
        }
        if (state === 'infile') {
          if (payload.length === 0) {
            this.events.push('local infile end');
          } else {
            this.events.push(`local infile data ${payload.length} bytes`);
          }
          continue;
        }
        // state === 'ready': a command.
        const command = payload[0];
        if (command === 0x01) {
          this.events.push('quit');
          continue;
        }
        if (command !== 0x03) {
          this.events.push(`command ${command?.toString(16)}`);
          write(1, packets.err(1047, '08S01', 'Unknown command (fake server)'));
          continue;
        }
        const queryText = payload.subarray(1).toString('utf8');
        this.events.push(`query ${queryText}`);
        queries++;
        if (queries < (this.options.atQuery ?? 1)) {
          // Before the chosen statement: answer as a server would, well enough for the client to
          // go on (`SELECT CONNECTION_ID()` gets the handshake's id; anything else an OK).
          const flags = this.responses[this.responses.length - 1]?.flags ?? 0;
          if (/^\s*SELECT\s+CONNECTION_ID\(\)\s*$/i.test(queryText)) {
            for (const [i, p] of oneRowResult('CONNECTION_ID()', String(THREAD_ID), (flags & CLIENT_DEPRECATE_EOF) !== 0).entries()) write(1 + i, p);
          } else {
            write(1, packets.ok());
          }
          continue;
        }
        switch (this.options.afterLogin ?? 'error') {
          case 'local-infile':
            state = 'infile';
            write(1, packets.localInfile(this.options.infilePath ?? '/etc/passwd'));
            continue;
          case 'huge-packet':
            state = 'done';
            this.sendHuge(stream);
            return;
          default:
            write(1, packets.err(1105, 'HY000', 'the fake server ends here'));
            finish();
            return;
        }
      }
    };
    stream.on('data', onData);
  }

  private answerResponse(response: HandshakeResponse, seq: number, write: (seq: number, payload: Buffer) => void, finish: () => void): 'auth-more' | 'switch' | 'ready' | 'done' {
    switch (this.login) {
      case 'fast-ok':
        write(seq + 1, Buffer.from([0x01, 0x03]));
        write(seq + 2, packets.ok());
        return 'ready';
      case 'full-auth':
        write(seq + 1, Buffer.from([0x01, 0x04]));
        return 'auth-more';
      case 'switch-clear':
        write(seq + 1, Buffer.concat([Buffer.from([0xfe]), Buffer.from('mysql_clear_password\0', 'latin1')]));
        return 'switch';
      case 'switch-native':
        write(seq + 1, Buffer.concat([Buffer.from([0xfe]), Buffer.from('mysql_native_password\0', 'latin1'), randomBytes(20).map((b) => (b & 0x7f) || 1), Buffer.from([0])]));
        return 'switch';
      case 'native-default':
        if (response.plugin === 'mysql_native_password') {
          write(seq + 1, packets.err(1045, '28000', 'Access denied (fake server ends here)'));
          finish();
          return 'done';
        }
        write(seq + 1, Buffer.concat([Buffer.from([0xfe]), Buffer.from('mysql_native_password\0', 'latin1'), randomBytes(20).map((b) => (b & 0x7f) || 1), Buffer.from([0])]));
        return 'switch';
    }
  }

  /** A packet header claiming 0xFFFFFF bytes (so a chain follows), then data while the client reads. */
  private sendHuge(stream: Duplex): void {
    const limit = this.options.hugeBytes ?? 64 * 1024 * 1024;
    const header = Buffer.alloc(4);
    header.writeUIntLE(0xffffff, 0, 3);
    header[3] = 1;
    stream.write(header);
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    const pump = () => {
      while (!stream.destroyed && this.hugeBytesSent < limit) {
        this.hugeBytesSent += chunk.length;
        if (!stream.write(chunk)) {
          stream.once('drain', pump);
          return;
        }
      }
    };
    pump();
  }
}

/** The connection id the handshake gives. */
const THREAD_ID = 4242;

function lenencInt(n: number): Buffer {
  return n < 251 ? Buffer.from([n]) : Buffer.from([0xfc, n & 0xff, n >> 8]);
}

function lenencText(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([lenencInt(bytes.length), bytes]);
}

/** A text result set of one BIGINT column and one row, as payloads in order (protocol 4.1). */
function oneRowResult(name: string, value: string, deprecateEof: boolean): Buffer[] {
  const definition = Buffer.concat([
    lenencText('def'),
    lenencText(''),
    lenencText(''),
    lenencText(''),
    lenencText(name),
    lenencText(''),
    Buffer.from([0x0c, 63, 0, 21, 0, 0, 0, 0x08, 0x81, 0x00, 0x00, 0x00, 0x00]),
  ]);
  const eof = Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00]);
  const end = deprecateEof ? Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]) : eof;
  return [Buffer.from([1]), definition, ...(deprecateEof ? [] : [eof]), lenencText(value), end];
}

function parseHandshakeResponse(payload: Buffer): HandshakeResponse {
  const flags = payload.readUInt32LE(0);
  let at = 32;
  const userEnd = payload.indexOf(0, at);
  const user = payload.subarray(at, userEnd).toString('utf8');
  at = userEnd + 1;
  let authResponse: Buffer;
  if (flags & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) {
    const [n, used] = readLenenc(payload, at);
    authResponse = payload.subarray(at + used, at + used + n);
    at += used + n;
  } else {
    const n = payload[at]!;
    authResponse = payload.subarray(at + 1, at + 1 + n);
    at += 1 + n;
  }
  let database: string | null = null;
  if (flags & CLIENT_CONNECT_WITH_DB && at < payload.length) {
    const end = payload.indexOf(0, at);
    database = payload.subarray(at, end < 0 ? payload.length : end).toString('utf8');
    at = end < 0 ? payload.length : end + 1;
  }
  let plugin: string | null = null;
  if (flags & CLIENT_PLUGIN_AUTH && at < payload.length) {
    const end = payload.indexOf(0, at);
    plugin = payload.subarray(at, end < 0 ? payload.length : end).toString('latin1');
  }
  return { flags, user, authResponse, database, plugin };
}
