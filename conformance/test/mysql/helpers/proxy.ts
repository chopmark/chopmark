// A proxy between Chopmark and MySQL that can cut a connection, or change a reply, at a
// chosen statement of the wire protocol (engines plan, section 8.2). It listens on a Unix
// socket in the test's directory, so Chopmark reaches it under its socket rule, and forwards
// to the server's own socket (or another, after retarget). It reads packet frames only
// (three bytes of length, one of sequence id, the payload); it changes nothing it forwards.
//
// A statement is a COM_QUERY packet (sequence id 0, command byte 0x03) from the client. A
// fault is armed for the next statement whose text matches: a string matches the whole text
// (trimmed, in any case), a RegExp is tested against the text.
//
//   drop-before   the statement is never forwarded; both sides are closed.
//   drop-after    the statement is forwarded; the first packet of the server's reply is not
//                 forwarded, and both sides are closed (the reply is lost).
//   hold          the statement is held; the client side is closed; the server side stays
//                 open (its transaction stays open) until release(): 'forward' sends the
//                 statement and closes after its reply, 'drop' closes without it.
//   pause         the statement is held and nothing more is forwarded from the client; both
//                 sides stay open until release('forward'), which sends it on and lets the
//                 conversation go on as if nothing happened (or 'drop': close both).
//   pause-next    the statement and its reply pass; the next command of that connection is
//                 held as for pause.
//   keep          as pause, but when the client closes its side the server side stays open (as a
//                 server thread busy with a long statement does not notice its client leave):
//                 only a KILL, or release('drop'), ends it. (Added in the fifth round.)
//
// Faults in the reply (the statement is forwarded and the server answers it; for COMMIT the
// reply is one packet, OK or ERR):
//   replace-reply   the first packet of the reply is replaced by the given packets (their
//                   sequence ids are set from the first one's on).
//   inject-after    the first packet of the reply is forwarded, then the given packets.
//   truncate-reply  only the first `bytes` bytes of the first packet of the reply are sent,
//                   then both sides are closed.
//   mutate-reply    the first packet of the reply is passed through `mutate` (for example
//                   to set the "in transaction" bit of an OK packet's status).
//
// Builders for packets are in `packets` below.

import { createServer, connect, type Server, type Socket } from 'node:net';
import { existsSync, unlinkSync } from 'node:fs';

export type ProxyFault = 'drop-before' | 'drop-after' | 'hold' | 'pause' | 'pause-next' | 'keep' | ReplyFault;
export type ReplyFault = 'replace-reply' | 'inject-after' | 'truncate-reply' | 'mutate-reply';

export interface FaultOptions {
  /** Payloads (without the 4-byte header) for replace-reply and inject-after. */
  payloads?: Buffer[];
  /** For truncate-reply: how many bytes of the reply's first packet (header included) are sent. */
  bytes?: number;
  /** For inject-after: send the reply and the given packets in one write (default: one write each). */
  together?: boolean;
  /** For mutate-reply: the new payload, from the server's. */
  mutate?: (payload: Buffer) => Buffer;
}

interface Armed {
  match: string | RegExp;
  action: ProxyFault;
  options: FaultOptions;
  fired: (info: string) => void;
}

const REPLY_FAULTS: readonly string[] = ['replace-reply', 'inject-after', 'truncate-reply', 'mutate-reply'];

const CLIENT_SSL = 0x800;
const CLIENT_QUERY_ATTRIBUTES = 1 << 27;
export const SERVER_STATUS_IN_TRANS = 0x0001;
export const SERVER_STATUS_AUTOCOMMIT = 0x0002;

/** One frame: a 4-byte header and its payload. */
export function frame(seq: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUIntLE(payload.length, 0, 3);
  head[3] = seq & 0xff;
  return Buffer.concat([head, payload]);
}

function lenenc(n: number): Buffer {
  if (n < 251) return Buffer.from([n]);
  if (n < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = 0xfc;
    b.writeUInt16LE(n, 1);
    return b;
  }
  const b = Buffer.alloc(4);
  b[0] = 0xfd;
  b.writeUIntLE(n, 1, 3);
  return b;
}

/** Reads a length-encoded integer; returns [value, bytes used]. */
export function readLenenc(buf: Buffer, at: number): [number, number] {
  const first = buf[at]!;
  if (first < 0xfb) return [first, 1];
  if (first === 0xfc) return [buf.readUInt16LE(at + 1), 3];
  if (first === 0xfd) return [buf.readUIntLE(at + 1, 3), 4];
  if (first === 0xfe) return [Number(buf.readBigUInt64LE(at + 1)), 9];
  throw new Error(`Not a length-encoded integer: 0x${first.toString(16)}`);
}

/** Payloads as MySQL writes them, for the reply faults and the fake server. */
export const packets = {
  /** An OK packet (protocol 4.1, no session tracking, no info). */
  ok(options: { affectedRows?: number; lastInsertId?: number; status?: number; warnings?: number } = {}): Buffer {
    const status = Buffer.alloc(4);
    status.writeUInt16LE(options.status ?? SERVER_STATUS_AUTOCOMMIT, 0);
    status.writeUInt16LE(options.warnings ?? 0, 2);
    return Buffer.concat([Buffer.from([0x00]), lenenc(options.affectedRows ?? 0), lenenc(options.lastInsertId ?? 0), status]);
  },
  /** An ERR packet with an SQL state. */
  err(code: number, sqlState: string, message: string): Buffer {
    const head = Buffer.alloc(3);
    head[0] = 0xff;
    head.writeUInt16LE(code, 1);
    return Buffer.concat([head, Buffer.from('#' + sqlState, 'latin1'), Buffer.from(message, 'utf8')]);
  },
  /** Bytes that are no packet MySQL sends in reply to COMMIT. */
  garbage(): Buffer {
    return Buffer.from([0x7a, 0x01, 0x02, 0x03, 0x67, 0x61, 0x72, 0x62, 0x6c, 0x65, 0x64]);
  },
  /** A LOCAL INFILE request for a file on the client's machine. */
  localInfile(path: string): Buffer {
    return Buffer.concat([Buffer.from([0xfb]), Buffer.from(path, 'utf8')]);
  },
};

/** The status flags of an OK packet's payload (protocol 4.1), and where they are. */
export function okStatus(payload: Buffer): { status: number; at: number } {
  if (payload[0] !== 0x00 && payload[0] !== 0xfe) throw new Error(`Not an OK packet: 0x${payload[0]!.toString(16)}`);
  let at = 1;
  at += readLenenc(payload, at)[1];
  at += readLenenc(payload, at)[1];
  return { status: payload.readUInt16LE(at), at };
}

/** An OK packet's payload with its status flags changed. */
export function withStatus(payload: Buffer, change: (status: number) => number): Buffer {
  const { status, at } = okStatus(payload);
  const copy = Buffer.from(payload);
  copy.writeUInt16LE(change(status) & 0xffff, at);
  return copy;
}

/** Splits a byte stream into MySQL frames (header and payload). */
class Framer {
  private parts: Buffer[] = [];
  private total = 0;

  push(chunk: Buffer): Buffer[] {
    this.parts.push(chunk);
    this.total += chunk.length;
    const out: Buffer[] = [];
    for (;;) {
      if (this.total < 4) break;
      if (this.parts[0]!.length < 4) this.parts = [Buffer.concat(this.parts)];
      const need = 4 + this.parts[0]!.readUIntLE(0, 3);
      if (this.total < need) break;
      const all = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts);
      out.push(all.subarray(0, need));
      const rest = all.subarray(need);
      this.parts = rest.length > 0 ? [rest] : [];
      this.total = rest.length;
    }
    return out;
  }

  /** Bytes not yet part of a whole frame. */
  rest(): Buffer {
    return Buffer.concat(this.parts);
  }
}

interface Held {
  server: Socket;
  frame: Buffer;
  /** The held statement's text, and how to record it once it is sent. */
  sent?: () => void;
  /** For pause and pause-next: forwards the held frame and resumes the connection. */
  resume?: () => void;
  /** For hold: close after the reply to the forwarded statement. */
  closeAfterReply: boolean;
  /** For keep: the server side stays open when the client closes. */
  keepServer?: boolean;
}

/** The text of a COM_QUERY frame, or null for any other frame. */
function queryText(f: Buffer, queryAttributes: boolean): string | null {
  if (f[3] !== 0 || f[4] !== 0x03) return null;
  let at = 5;
  if (queryAttributes) {
    const [count, used] = readLenenc(f, at);
    at += used;
    at += readLenenc(f, at)[1];
    if (count !== 0) return null; // Chopmark sends no query attributes; such a frame is not matched
  }
  return f.subarray(at).toString('utf8');
}

function matches(match: string | RegExp, text: string): boolean {
  return typeof match === 'string' ? text.trim().toUpperCase() === match.trim().toUpperCase() : match.test(text);
}

export class MysqlProxy {
  private server: Server | null = null;
  private armed: Armed | null = null;
  private held: Held | null = null;
  private readonly sockets = new Set<Socket>();
  private targetSocket: string;
  /** The Unix socket Chopmark connects to. */
  readonly path: string;
  /** Client connections accepted so far. */
  connections = 0;
  /** Every statement text forwarded to the server, in order, with its connection number. */
  readonly statements: { connection: number; text: string }[] = [];

  constructor(path: string, targetSocket: string) {
    this.path = path;
    this.targetSocket = targetSocket;
  }

  /** Sends new connections to another server's socket (connections already made stay). */
  retarget(targetSocket: string): void {
    this.targetSocket = targetSocket;
  }

  async start(): Promise<string> {
    if (existsSync(this.path)) unlinkSync(this.path);
    this.server = createServer((client) => this.accept(client));
    await new Promise<void>((resolveListen, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.path, () => resolveListen());
    });
    return this.path;
  }

  /** Arms one fault; the promise settles when it fires. */
  arm(match: string | RegExp, action: ProxyFault, options: FaultOptions = {}): Promise<string> {
    return new Promise((resolveFired) => {
      this.armed = { match, action, options, fired: resolveFired };
    });
  }

  /** Disarms a fault that has not fired. */
  disarm(): void {
    this.armed = null;
  }

  /** Ends a hold or a pause. */
  release(how: 'forward' | 'drop'): void {
    const held = this.held;
    if (!held) throw new Error('Nothing is held.');
    this.held = null;
    if (how === 'drop') {
      held.server.destroy();
      return;
    }
    if (held.resume) {
      held.resume();
      return;
    }
    held.closeAfterReply = true;
    held.sent?.();
    held.server.write(held.frame);
  }

  /**
   * True while a statement is held or paused and its server side is still open. Once MySQL has
   * ended the held connection itself (a KILL from another session, as ruling R4-4 asks of
   * Chopmark after a lost COMMIT reply), nothing is held any more. (Eighth round, dispute W-8:
   * until then this stayed true until release(), so a test could not tell "the build ended the
   * session" from "the test had to".) release() is unchanged.
   */
  holding(): boolean {
    return this.held !== null && !this.held.server.destroyed;
  }

  private accept(client: Socket): void {
    const number = ++this.connections;
    const server = connect(this.targetSocket);
    this.sockets.add(client);
    this.sockets.add(server);
    const fromClient = new Framer();
    const fromServer = new Framer();
    let passthrough = false;
    let queryAttributes = false;
    let replyFault: { armed: Armed; text: string } | null = null;
    let dropReply: (() => void) | null = null;
    let pauseNext = false;
    let holdingThis: Held | null = null;
    let paused: Buffer[] | null = null;
    const closeBoth = () => {
      client.destroy();
      server.destroy();
    };
    client.on('error', () => {});
    server.on('error', () => {});
    client.on('close', () => {
      this.sockets.delete(client);
      if (!holdingThis || (holdingThis.resume && !holdingThis.keepServer)) server.destroy();
    });
    server.on('close', () => {
      this.sockets.delete(server);
      client.destroy();
    });

    const pauseWith = (f: Buffer, text: string, fired: (info: string) => void) => {
      paused = [];
      const held: Held = {
        server,
        frame: Buffer.from(f),
        closeAfterReply: false,
        resume: () => {
          const queued = paused ?? [];
          paused = null;
          holdingThis = null;
          this.statements.push({ connection: number, text });
          server.write(f);
          for (const q of queued) server.write(q);
        },
      };
      holdingThis = held;
      this.held = held;
      fired(`pausing ${text}; both sides stay open`);
    };

    client.on('data', (chunk: Buffer) => {
      if (passthrough) {
        server.write(chunk);
        return;
      }
      if (holdingThis && !holdingThis.resume) return;
      for (const f of fromClient.push(chunk)) {
        if (paused) {
          paused.push(f);
          continue;
        }
        // The client's login answer: an SSL request means the rest is encrypted, and is passed on as it is.
        if (f[3] === 1 && f.length >= 8) {
          const flags = f.readUInt32LE(4);
          queryAttributes = (flags & CLIENT_QUERY_ATTRIBUTES) !== 0;
          if (f.length === 4 + 32 && (flags & CLIENT_SSL) !== 0) {
            server.write(f);
            const rest = fromClient.rest();
            if (rest.length > 0) server.write(rest);
            passthrough = true;
            return;
          }
        }
        if (f[3] === 0 && pauseNext) {
          pauseNext = false;
          const text = queryText(f, queryAttributes) ?? `command 0x${f[4]?.toString(16)}`;
          const fired = this.pendingFired;
          this.pendingFired = null;
          pauseWith(f, text, fired ?? (() => {}));
          continue;
        }
        const text = queryText(f, queryAttributes);
        const armed = this.armed;
        if (armed && text !== null && matches(armed.match, text)) {
          this.armed = null;
          switch (armed.action) {
            case 'drop-before':
              closeBoth();
              armed.fired(`dropped before forwarding ${text}`);
              return;
            case 'pause':
              pauseWith(f, text, armed.fired);
              continue;
            case 'keep':
              pauseWith(f, text, armed.fired);
              holdingThis!.keepServer = true;
              continue;
            case 'pause-next':
              pauseNext = true;
              this.pendingFired = armed.fired;
              break;
            case 'hold':
              holdingThis = { server, frame: Buffer.from(f), closeAfterReply: false, sent: () => this.statements.push({ connection: number, text }) };
              this.held = holdingThis;
              client.destroy();
              armed.fired(`holding ${text}; the server side stays open`);
              return;
            case 'drop-after':
              dropReply = () => armed.fired(`dropped the reply to ${text}`);
              break;
            default:
              if (REPLY_FAULTS.includes(armed.action)) replyFault = { armed, text };
          }
        }
        if (text !== null) this.statements.push({ connection: number, text });
        server.write(f);
      }
    });

    server.on('data', (chunk: Buffer) => {
      if (passthrough) {
        client.write(chunk);
        return;
      }
      for (const f of fromServer.push(chunk)) {
        if (holdingThis && !holdingThis.resume) {
          if (holdingThis.closeAfterReply) {
            server.destroy();
            return;
          }
          continue;
        }
        if (dropReply) {
          const fire = dropReply;
          dropReply = null;
          closeBoth();
          fire();
          return;
        }
        if (replyFault) {
          const { armed, text } = replyFault;
          replyFault = null;
          const seq = f[3]!;
          const payload = f.subarray(4);
          switch (armed.action) {
            case 'replace-reply': {
              const list = armed.options.payloads ?? [];
              list.forEach((p, i) => client.write(frame(seq + i, p)));
              armed.fired(`replaced the reply to ${text} with ${list.length} packet(s)`);
              continue;
            }
            case 'inject-after': {
              const list = armed.options.payloads ?? [];
              if (armed.options.together) {
                // One write: the extra packets arrive with the reply, never after the client has read it.
                client.write(Buffer.concat([f, ...list.map((p, i) => frame(seq + 1 + i, p))]));
              } else {
                client.write(f);
                list.forEach((p, i) => client.write(frame(seq + 1 + i, p)));
              }
              armed.fired(`injected ${list.length} packet(s) after the reply to ${text}${armed.options.together ? ', in one write' : ''}`);
              continue;
            }
            case 'truncate-reply': {
              const bytes = armed.options.bytes ?? 1;
              client.write(f.subarray(0, bytes), () => closeBoth());
              armed.fired(`sent ${bytes} byte(s) of the reply to ${text}, then closed`);
              return;
            }
            case 'mutate-reply': {
              const mutate = armed.options.mutate ?? ((p: Buffer) => p);
              client.write(frame(seq, mutate(Buffer.from(payload))));
              armed.fired(`changed the reply to ${text}`);
              continue;
            }
          }
        }
        client.write(f);
      }
    });
  }

  private pendingFired: ((info: string) => void) | null = null;

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.held = null;
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
    if (existsSync(this.path)) unlinkSync(this.path);
  }
}
