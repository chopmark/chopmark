// A TCP proxy between Chopmark and Postgres that changes what the server says about its own
// version (ruling C2 of P3-rulings-postgres-13-15.md, Addendum 3). Everything else it forwards
// as it is.
//
// The server tells a client its version twice: in the server_version parameter it reports at
// login (a ParameterStatus message), and in the answer to a query such as
// current_setting('server_version_num'). A pooler, a proxy or a fork can get the first wrong or
// leave it out. This proxy can:
//   login: 'drop'          leave server_version out of the login
//   login: '<text>'        report <text> as server_version at login (for example '14.12')
//   blank: '<digits>'      in every row the server sends, write each occurrence of <digits> (the
//                          server's server_version_num, such as 150020) as x's of the same
//                          length, so the number cannot be read
// The mode is read when a connection is accepted, and holds for that connection: set() changes
// it for the connections made after it.
//
// It reads message frames only (a type byte and a length), after the untyped messages a client
// starts with (an SSL or GSS encryption request, whose one-byte answer it forwards as it is, and
// the startup message).

import { createServer, connect, type Server, type Socket } from 'node:net';

export interface VersionMode {
  login?: 'drop' | string;
  blank?: string;
}

const SSL_REQUEST = 80877103;
const GSS_REQUEST = 80877104;

export class VersionProxy {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private mode: VersionMode = {};
  port = 0;
  /** Connections accepted so far, and how many of them were changed (a mode other than none). */
  accepted = 0;
  changed = 0;
  private readonly targetPort: number;

  constructor(targetPort: number) {
    this.targetPort = targetPort;
  }

  /** The mode for the connections accepted from now on. */
  set(mode: VersionMode): void {
    this.mode = { ...mode };
  }

  async start(): Promise<number> {
    this.server = createServer((client) => this.accept(client));
    await new Promise<void>((resolveListen) => this.server!.listen(0, '127.0.0.1', () => resolveListen()));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
  }

  private accept(client: Socket): void {
    const mode = { ...this.mode };
    this.accepted++;
    if (mode.login !== undefined || mode.blank !== undefined) this.changed++;
    const server = connect(this.targetPort, '127.0.0.1');
    client.setNoDelay(true);
    server.setNoDelay(true);
    this.sockets.add(client);
    this.sockets.add(server);
    client.on('error', () => {});
    server.on('error', () => {});
    client.on('close', () => {
      this.sockets.delete(client);
      server.destroy();
    });
    server.on('close', () => {
      this.sockets.delete(server);
      client.destroy();
    });

    // Client to server: forwarded as it is. The untyped messages at the start are read only to
    // count the encryption requests, each of which the server answers with one byte, unframed.
    let startup = true;
    let pending = Buffer.alloc(0);
    let singleBytes = 0;
    client.on('data', (chunk: Buffer) => {
      server.write(chunk);
      if (!startup) return;
      pending = Buffer.concat([pending, chunk]);
      while (startup && pending.length >= 8) {
        const length = pending.readInt32BE(0);
        if (pending.length < length) break;
        const code = pending.readInt32BE(4);
        pending = pending.subarray(length);
        if (code === SSL_REQUEST || code === GSS_REQUEST) singleBytes++;
        else startup = false;
      }
    });

    // Server to client: frames, some changed.
    let parts = Buffer.alloc(0);
    const blank = mode.blank ? Buffer.from(mode.blank) : null;
    server.on('data', (chunk: Buffer) => {
      parts = Buffer.concat([parts, chunk]);
      for (;;) {
        if (singleBytes > 0) {
          if (parts.length < 1) break;
          const answer = parts.subarray(0, 1);
          parts = parts.subarray(1);
          singleBytes--;
          client.write(answer);
          // An encryption the server accepted cannot be read past this point.
          if (answer[0] !== 0x4e /* N */) {
            if (parts.length > 0) client.write(parts);
            parts = Buffer.alloc(0);
            server.removeAllListeners('data');
            server.on('data', (rest: Buffer) => client.write(rest));
            return;
          }
          continue;
        }
        if (parts.length < 5) break;
        const length = parts.readInt32BE(1);
        if (parts.length < length + 1) break;
        let frame = Buffer.from(parts.subarray(0, length + 1));
        parts = parts.subarray(length + 1);
        const type = frame[0];
        if (type === 0x53 /* S */ && mode.login !== undefined) {
          const body = frame.subarray(5);
          const end = body.indexOf(0);
          const name = body.subarray(0, end).toString('utf8');
          if (name === 'server_version') {
            if (mode.login === 'drop') continue;
            frame = parameterStatus(name, mode.login);
          }
        }
        if (type === 0x44 /* D */ && blank) {
          let at = frame.indexOf(blank, 5);
          while (at >= 0) {
            frame.fill('x', at, at + blank.length);
            at = frame.indexOf(blank, at + blank.length);
          }
        }
        client.write(frame);
      }
    });
  }
}

function parameterStatus(name: string, value: string): Buffer {
  const body = Buffer.concat([Buffer.from(name + '\0'), Buffer.from(value + '\0')]);
  const head = Buffer.alloc(5);
  head.write('S', 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}
