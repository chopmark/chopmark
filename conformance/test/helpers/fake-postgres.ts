// A small fake Postgres server that misbehaves on purpose, for testing how a
// client logs in and how it reads replies (design sections 15.1 and 16.1). It
// speaks just enough of the wire protocol: the encryption request (declined,
// or accepted with a given certificate), the startup message, the login
// methods below, and one reply to the first query. It records what the client
// sent, so a test can see, for example, whether a password was sent at all.
//
// Behaviours (what the server does after the startup message):
//   ok-without-final     starts SCRAM, takes the client's proof, then says the
//                        login succeeded without sending its own final proof.
//   switch-to-cleartext  starts SCRAM, then asks for the password in clear.
//   trust                says the login succeeded at once, asking for nothing.
//   cleartext            asks for the password in clear.
//   md5                  asks for an MD5 password.
//   scram                a real SCRAM-SHA-256 login (needs the password), with
//                        the server's own final proof.
//   huge-frame           a real SCRAM login, then answers the first query with
//                        a message header claiming 1 GiB, followed by a little
//                        data, and keeps the socket open.
//   parameter-flood      a real SCRAM login, then thousands of different
//                        parameter messages before it says it is ready.
// After a login that "succeeds", the first query is answered with a FATAL error.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import type { Duplex } from 'node:stream';

export type FakeBehaviour = 'ok-without-final' | 'switch-to-cleartext' | 'trust' | 'cleartext' | 'md5' | 'scram' | 'huge-frame' | 'parameter-flood';

export interface FakeOptions {
  /** The password a real SCRAM login checks against. */
  password?: string;
  /** Accept encryption with this certificate (PEM file paths) instead of declining it. */
  tls?: { cert: string; key: string };
  /** The address to listen on (default 127.0.0.1). */
  host?: string;
  /** How many parameter messages parameter-flood sends (default 5000). */
  parameters?: number;
  /** The SCRAM iteration count the server asks for (default 4096). */
  iterations?: number;
  /** The message of the FATAL error that answers the first query (default "the fake server ends here"). */
  fatalText?: string;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

function int32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}

const cstring = (text: string) => Buffer.from(text + '\0', 'utf8');

const authenticationOk = () => message('R', int32(0));
const readyForQuery = () => message('Z', Buffer.from('I'));
const parameterStatus = (name: string, value: string) => message('S', Buffer.concat([cstring(name), cstring(value)]));
const fatal = (code: string, text: string) =>
  message('E', Buffer.concat([cstring('SFATAL'), cstring('VFATAL'), cstring(`C${code}`), cstring(`M${text}`), Buffer.from([0])]));

/** What a real server reports after a login. */
function loggedIn(): Buffer {
  return Buffer.concat([
    authenticationOk(),
    parameterStatus('server_version', '16.0'),
    parameterStatus('client_encoding', 'UTF8'),
    parameterStatus('standard_conforming_strings', 'on'),
    message('K', Buffer.concat([int32(1234), int32(5678)])),
    readyForQuery(),
  ]);
}

const hmac = (key: Buffer, text: string) => createHmac('sha256', key).update(text).digest();

export class FakePostgres {
  private server: Server | null = null;
  private readonly sockets = new Set<Duplex>();
  port = 0;
  /**
   * What the client did, in order: "ssl request", "tls servername <name or none>", "startup",
   * "sasl initial", "sasl response", "password <text>", "query <text>", "message <type>",
   * "terminate", "closed".
   */
  readonly events: string[] = [];
  /** TCP connections accepted, whether or not anything was sent on them. */
  connections = 0;
  /** Bytes of the huge frame the client was sent before it closed the connection. */
  hugeBytesSent = 0;
  private readonly behaviour: FakeBehaviour;
  private readonly options: FakeOptions;

  constructor(behaviour: FakeBehaviour, options: FakeOptions = {}) {
    this.behaviour = behaviour;
    this.options = options;
  }

  async start(): Promise<number> {
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolveListen) => this.server!.listen(0, this.options.host ?? '127.0.0.1', () => resolveListen()));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
  }

  /** The events after the startup message, other than the connection closing. */
  afterStartup(): string[] {
    const start = this.events.indexOf('startup');
    return start < 0 ? [] : this.events.slice(start + 1).filter((e) => e !== 'closed');
  }

  private accept(socket: Socket): void {
    this.connections++;
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      this.events.push('closed');
      this.sockets.delete(socket);
    });
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      const length = buffer.readInt32BE(0);
      const code = buffer.readInt32BE(4);
      if (code !== 80877103 && code !== 80877104) {
        // A plain startup message: the conversation goes on, unencrypted, on this socket.
        socket.removeListener('data', onData);
        this.converse(socket, buffer);
        return;
      }
      if (buffer.length < length) return;
      buffer = buffer.subarray(length);
      this.events.push('ssl request');
      if (code === 80877103 && this.options.tls) {
        socket.removeListener('data', onData);
        socket.write('S');
        const secure = new TLSSocket(socket, {
          isServer: true,
          secureContext: createSecureContext({ cert: readFileSync(this.options.tls.cert), key: readFileSync(this.options.tls.key) }),
          ALPNProtocols: ['postgresql'],
        });
        secure.on('error', () => {});
        this.sockets.add(secure);
        let named = false;
        secure.on('data', () => {
          if (!named) {
            named = true;
            const name = (secure as TLSSocket & { servername?: string | false }).servername;
            this.events.push(`tls servername ${name || 'none'}`);
          }
        });
        this.converse(secure, Buffer.alloc(0));
        return;
      }
      socket.write('N');
    };
    socket.on('data', onData);
  }

  /** The conversation from the startup message on, over a plain or an encrypted stream. */
  private converse(stream: Duplex, initial: Buffer): void {
    let buffer = initial;
    let started = false;
    let state: 'sasl-initial' | 'sasl-response' | 'password' | 'ready' | 'done' = 'sasl-initial';
    let clientFirstBare = '';
    let serverFirst = '';
    let salt = Buffer.alloc(0);
    const iterations = this.options.iterations ?? 4096;
    const write = (data: Buffer | string) => {
      if (!stream.destroyed) stream.write(data);
    };
    const handle = () => {
      for (;;) {
        if (!started) {
          if (buffer.length < 8) return;
          const length = buffer.readInt32BE(0);
          if (buffer.length < length) return;
          buffer = buffer.subarray(length);
          started = true;
          this.events.push('startup');
          state = this.afterStartupMessage(write);
          continue;
        }
        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0]!);
        const length = buffer.readInt32BE(1);
        if (buffer.length < length + 1) return;
        const body = buffer.subarray(5, length + 1);
        buffer = buffer.subarray(length + 1);
        if (type === 'X') {
          this.events.push('terminate');
          continue;
        }
        if (type === 'Q') {
          this.events.push(`query ${body.subarray(0, body.length - 1).toString('utf8')}`);
          if (state === 'ready' && this.behaviour === 'huge-frame') {
            state = 'done';
            this.sendHugeFrame(stream);
          } else {
            write(fatal('08P01', this.options.fatalText ?? 'the fake server ends here'));
            stream.end();
          }
          continue;
        }
        if (type !== 'p') {
          this.events.push(`message ${type}`);
          continue;
        }
        if (state === 'password') {
          this.events.push(`password ${body.subarray(0, body.length - 1).toString('utf8')}`);
          state = 'ready';
          write(loggedIn());
          continue;
        }
        if (state === 'sasl-initial') {
          // mechanism name, then int32 length, then client-first-message "n,,n=,r=<nonce>".
          const end = body.indexOf(0);
          const first = body.subarray(end + 5).toString('utf8');
          clientFirstBare = first.replace(/^[^,]*,[^,]*,/, '');
          const clientNonce = /r=([^,]+)/.exec(first)?.[1] ?? '';
          this.events.push('sasl initial');
          if (this.behaviour === 'switch-to-cleartext') {
            state = 'password';
            write(message('R', int32(3)));
            continue;
          }
          state = 'sasl-response';
          salt = randomBytes(16);
          serverFirst = `r=${clientNonce}${randomBytes(18).toString('base64')},s=${salt.toString('base64')},i=${iterations}`;
          write(message('R', Buffer.concat([int32(11), Buffer.from(serverFirst, 'utf8')])));
          continue;
        }
        if (state === 'sasl-response') {
          this.events.push('sasl response');
          if (this.behaviour === 'ok-without-final') {
            // The login "succeeds" without AuthenticationSASLFinal: the server never proves it knows the password.
            state = 'ready';
            write(Buffer.concat([authenticationOk(), parameterStatus('server_version', '16.0'), readyForQuery()]));
            continue;
          }
          const final = body.toString('utf8');
          const withoutProof = final.replace(/,p=[^,]*$/, '');
          const proof = Buffer.from(/,p=([^,]*)$/.exec(final)?.[1] ?? '', 'base64');
          const salted = pbkdf2Sync(this.options.password ?? '', salt, iterations, 32, 'sha256');
          const clientKey = hmac(salted, 'Client Key');
          const storedKey = createHash('sha256').update(clientKey).digest();
          const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
          const clientSignature = hmac(storedKey, authMessage);
          const expected = Buffer.from(clientKey.map((b, i) => b ^ clientSignature[i]!));
          if (!expected.equals(proof)) {
            this.events.push('wrong password');
            write(fatal('28P01', 'password authentication failed (fake server)'));
            stream.end();
            state = 'done';
            continue;
          }
          const serverSignature = hmac(hmac(salted, 'Server Key'), authMessage);
          write(message('R', Buffer.concat([int32(12), Buffer.from(`v=${serverSignature.toString('base64')}`, 'utf8')])));
          state = 'ready';
          if (this.behaviour === 'parameter-flood') {
            const parts: Buffer[] = [authenticationOk()];
            for (let i = 0; i < (this.options.parameters ?? 5000); i++) parts.push(parameterStatus(`flood_${i}`, 'x'.repeat(200)));
            parts.push(readyForQuery());
            write(Buffer.concat(parts));
          } else {
            write(loggedIn());
          }
          continue;
        }
        this.events.push(`unexpected ${type}`);
      }
    };
    stream.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      handle();
    });
    if (buffer.length > 0) handle();
  }

  /** What the server sends first, after the startup message; returns the state that follows. */
  private afterStartupMessage(write: (data: Buffer) => void): 'sasl-initial' | 'password' | 'ready' {
    switch (this.behaviour) {
      case 'trust':
        write(loggedIn());
        return 'ready';
      case 'cleartext':
        write(message('R', int32(3)));
        return 'password';
      case 'md5':
        write(message('R', Buffer.concat([int32(5), randomBytes(4)])));
        return 'password';
      default:
        // AuthenticationSASL offering SCRAM-SHA-256.
        write(message('R', Buffer.concat([int32(10), cstring('SCRAM-SHA-256'), Buffer.from([0])])));
        return 'sasl-initial';
    }
  }

  /** A message header claiming 1 GiB, then data a chunk at a time while the client keeps reading. */
  private sendHugeFrame(stream: Duplex): void {
    const header = Buffer.alloc(5);
    header.write('T', 0, 'latin1');
    header.writeInt32BE(1024 * 1024 * 1024, 1);
    stream.write(header);
    const chunk = Buffer.alloc(64 * 1024, 0x41);
    const pump = () => {
      while (!stream.destroyed && this.hugeBytesSent < 128 * 1024 * 1024) {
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
