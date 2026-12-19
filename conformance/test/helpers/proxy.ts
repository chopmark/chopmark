// A TCP proxy between Chopmark and Postgres that can cut a connection at a
// chosen point of the wire protocol. It reads message frames only (a type byte
// and a length); it does not change any message it forwards.
//
// Faults, armed for the next simple query whose text matches:
//   drop-before   the query is never forwarded; both sides are closed.
//   drop-after    the query is forwarded; when the server's CommandComplete
//                 for it arrives, it is not forwarded and both sides are closed.
//   hold          the query is held; the client side is closed; the server side
//                 stays open (its transaction stays open) until release().
//   pause         the query is held and nothing more is forwarded from the client;
//                 both sides stay open until release('forward'), which sends the
//                 query on and lets the conversation continue as if nothing happened.
//
// Faults in the reply, armed the same way; the query is forwarded and the server
// answers it (design section 18, finding 4: what Chopmark makes of a reply to
// COMMIT that is not the plain one):
//   inject-after      after the server's CommandComplete for the query, the given
//                     frames are sent to Chopmark before the rest of the reply.
//   replace-complete  the server's CommandComplete for the query is replaced by the
//                     given frames; the rest of the reply follows as sent.
//   replace-ready     the CommandComplete is forwarded; the ReadyForQuery after it is
//                     replaced by the given frames.
//   truncate-after    the CommandComplete is forwarded, then only the first `bytes`
//                     bytes of the next frame (the ReadyForQuery), and both sides are
//                     closed.
//
// The proxy also counts the bytes it handed to Chopmark's side of each
// connection (bytesToClient), so a test can see how much of a reply was read,
// and can send new connections to another server (retarget), as a changed
// DNS answer or a misrouted proxy would.

import { createServer, connect, type Server, type Socket } from 'node:net';

export type FaultAction = 'drop-before' | 'drop-after' | 'hold' | 'pause' | ReplyFault;
export type ReplyFault = 'inject-after' | 'replace-complete' | 'replace-ready' | 'truncate-after';

export interface FaultOptions {
  /** Frames for inject-after, replace-complete and replace-ready. */
  frames?: Buffer[];
  /** For truncate-after: how many bytes of the frame after the CommandComplete are sent. */
  bytes?: number;
}

interface Armed {
  query: string;
  action: FaultAction;
  options: FaultOptions;
  fired: (info: string) => void;
}

const REPLY_FAULTS: readonly string[] = ['inject-after', 'replace-complete', 'replace-ready', 'truncate-after'];

/** Message frames as Postgres writes them, for the reply faults. */
export const frames = {
  parameterStatus(name: string, value: string): Buffer {
    return frame('S', Buffer.concat([Buffer.from(name + '\0'), Buffer.from(value + '\0')]));
  },
  error(severity: string, code: string, message: string): Buffer {
    const fields = [`S${severity}`, `V${severity}`, `C${code}`, `M${message}`].map((f) => Buffer.from(f + '\0'));
    return frame('E', Buffer.concat([...fields, Buffer.from([0])]));
  },
  commandComplete(tag: string): Buffer {
    return frame('C', Buffer.from(tag + '\0'));
  },
  readyForQuery(status: 'I' | 'T' | 'E'): Buffer {
    return frame('Z', Buffer.from(status));
  },
  dataRow(cells: string[]): Buffer {
    const parts: Buffer[] = [Buffer.alloc(2)];
    parts[0]!.writeInt16BE(cells.length, 0);
    for (const c of cells) {
      const len = Buffer.alloc(4);
      len.writeInt32BE(Buffer.byteLength(c), 0);
      parts.push(len, Buffer.from(c));
    }
    return frame('D', Buffer.concat(parts));
  },
  /** A frame of a type Postgres never sends. */
  unknown(): Buffer {
    return frame('!', Buffer.from('garbled'));
  },
};

function frame(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'latin1');
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

function isReadyForQuery(frame: Buffer): boolean {
  return frame[0] === 0x5a; /* Z */
}

interface Held {
  server: Socket;
  message: Buffer;
  pendingCommandComplete: boolean;
  /** For a pause: forwards the held message and resumes the connection. */
  resume?: () => void;
}

/** Splits a stream of frames. The first client message (startup) has no type byte. */
class Framer {
  // Chunks are kept as they arrive and joined only when a whole frame is there,
  // so a frame of many megabytes costs one copy, not one per chunk.
  private parts: Buffer[] = [];
  private total = 0;
  private need = 0;
  private untypedFirst: boolean;
  constructor(untypedFirst: boolean) {
    this.untypedFirst = untypedFirst;
  }

  private head(n: number): Buffer {
    if (this.parts[0]!.length < n) this.parts = [Buffer.concat(this.parts)];
    return this.parts[0]!;
  }

  push(chunk: Buffer): Buffer[] {
    this.parts.push(chunk);
    this.total += chunk.length;
    const out: Buffer[] = [];
    for (;;) {
      if (this.need === 0) {
        const headerSize = this.untypedFirst ? 4 : 5;
        if (this.total < headerSize) break;
        const head = this.head(headerSize);
        this.need = this.untypedFirst ? head.readInt32BE(0) : head.readInt32BE(1) + 1;
      }
      if (this.total < this.need) break;
      const all = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts);
      const frame = all.subarray(0, this.need);
      const rest = all.subarray(this.need);
      this.parts = rest.length > 0 ? [rest] : [];
      this.total = rest.length;
      this.need = 0;
      if (this.untypedFirst) {
        const code = frame.length >= 8 ? frame.readInt32BE(4) : 0;
        // An SSL or GSS encryption request is followed by another untyped startup message.
        this.untypedFirst = code === 80877103 || code === 80877104;
      }
      out.push(frame);
    }
    return out;
  }
}

function queryText(frame: Buffer): string | null {
  if (frame[0] !== 0x51 /* Q */) return null;
  return frame.subarray(5, frame.length - 1).toString('utf8').trim();
}

function isCommandComplete(frame: Buffer): boolean {
  return frame[0] === 0x43; /* C */
}

export class FaultProxy {
  private server: Server | null = null;
  private armed: Armed | null = null;
  private held: Held | null = null;
  private readonly sockets = new Set<Socket>();
  port = 0;
  /** Bytes handed to Chopmark's side whose writes completed, over every connection so far. */
  private delivered = 0;
  private targetPort: number;

  constructor(targetPort: number) {
    this.targetPort = targetPort;
  }

  /** Sends new connections to another server on 127.0.0.1 (connections already made stay where they are). */
  retarget(port: number): void {
    this.targetPort = port;
  }

  async start(): Promise<number> {
    this.server = createServer((client) => this.accept(client));
    await new Promise<void>((resolveListen) => this.server!.listen(0, '127.0.0.1', () => resolveListen()));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  /** Arms one fault; the promise settles when it fires. */
  arm(query: string, action: FaultAction, options: FaultOptions = {}): Promise<string> {
    return new Promise((resolveFired) => {
      this.armed = { query: query.toUpperCase(), action, options, fired: resolveFired };
    });
  }

  /** Ends a hold: forward the held query (and close after its reply), or close the server side without it. */
  release(how: 'forward' | 'drop'): void {
    const held = this.held;
    if (!held) throw new Error('Nothing is held.');
    this.held = null;
    if (held.resume) {
      if (how === 'drop') {
        held.server.destroy();
        return;
      }
      held.resume();
      return;
    }
    if (how === 'drop') {
      held.server.destroy();
      return;
    }
    held.pendingCommandComplete = true;
    held.server.write(held.message);
  }

  /** True while a held transaction's server side is open. */
  holding(): boolean {
    return this.held !== null;
  }

  /**
   * Bytes handed to Chopmark's side of every connection whose writes completed
   * (the kernel took them). Large frames are handed over 64 KiB at a time, so a
   * reader that stops early leaves most of a large frame undelivered.
   */
  bytesToClient(): number {
    return this.delivered;
  }

  private forward(client: Socket, frame: Buffer): void {
    for (let at = 0; at < frame.length; at += 64 * 1024) {
      const piece = frame.subarray(at, Math.min(frame.length, at + 64 * 1024));
      client.write(piece, (error) => {
        if (!error) this.delivered += piece.length;
      });
    }
  }

  private accept(client: Socket): void {
    const server = connect(this.targetPort, '127.0.0.1');
    // The proxy writes each message on its own. With Nagle's algorithm on (Node's default), a
    // small write waits for the peer's ACK of the one before, and Linux delays that ACK by up to
    // 40 ms, so on Linux a reply of more than one message could wait that long at each step. In
    // CI the four files that send the most through this proxy ran 9 to 27 times slower than on
    // macOS, most other files 3 to 8 times, and the waits for recovery ran out. Turning Nagle off
    // changes when bytes leave, never which bytes or their order.
    client.setNoDelay(true);
    server.setNoDelay(true);
    this.sockets.add(client);
    this.sockets.add(server);
    const fromClient = new Framer(true);
    const fromServer = new Framer(false);
    let afterReply: (() => void) | null = null;
    // A reply fault waiting for the server's answer to the armed query (stage 0: before
    // its CommandComplete; stage 1: after it, waiting for the ReadyForQuery).
    let replyFault: { armed: Armed; text: string; stage: 0 | 1 } | null = null;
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
      if (!holdingThis) server.destroy();
    });
    server.on('close', () => {
      this.sockets.delete(server);
      client.destroy();
    });

    client.on('data', (chunk: Buffer) => {
      if (holdingThis && !holdingThis.resume) return;
      for (const frame of fromClient.push(chunk)) {
        if (paused) {
          paused.push(frame);
          continue;
        }
        const text = queryText(frame);
        const armed = this.armed;
        if (armed && text !== null && text.toUpperCase() === armed.query) {
          this.armed = null;
          if (armed.action === 'drop-before') {
            closeBoth();
            armed.fired(`dropped before forwarding ${text}`);
            return;
          }
          if (armed.action === 'pause') {
            paused = [];
            const held: Held = {
              server,
              message: Buffer.from(frame),
              pendingCommandComplete: false,
              resume: () => {
                const queued = paused ?? [];
                paused = null;
                holdingThis = null;
                server.write(frame);
                for (const f of queued) server.write(f);
              },
            };
            holdingThis = held;
            this.held = held;
            armed.fired(`pausing ${text}; both sides stay open`);
            continue;
          }
          if (armed.action === 'hold') {
            holdingThis = { server, message: Buffer.from(frame), pendingCommandComplete: false };
            this.held = holdingThis;
            client.destroy();
            armed.fired(`holding ${text}; the server-side transaction stays open`);
            return;
          }
          if (REPLY_FAULTS.includes(armed.action)) {
            replyFault = { armed, text, stage: 0 };
            server.write(frame);
            continue;
          }
          afterReply = () => armed.fired(`dropped the reply to ${text}`);
        }
        server.write(frame);
      }
    });

    server.on('data', (chunk: Buffer) => {
      for (const frame of fromServer.push(chunk)) {
        if (holdingThis && !holdingThis.resume) {
          if (holdingThis.pendingCommandComplete && isCommandComplete(frame)) {
            server.destroy();
            return;
          }
          continue;
        }
        if (afterReply && isCommandComplete(frame)) {
          const fire = afterReply;
          afterReply = null;
          closeBoth();
          fire();
          return;
        }
        if (replyFault) {
          const fault = replyFault;
          const extra = fault.armed.options.frames ?? [];
          if (fault.stage === 0 && isCommandComplete(frame)) {
            switch (fault.armed.action) {
              case 'inject-after':
                replyFault = null;
                this.forward(client, frame);
                for (const f of extra) this.forward(client, f);
                fault.armed.fired(`injected ${extra.length} frame(s) after the CommandComplete for ${fault.text}`);
                continue;
              case 'replace-complete':
                replyFault = null;
                for (const f of extra) this.forward(client, f);
                fault.armed.fired(`replaced the CommandComplete for ${fault.text} with ${extra.length} frame(s)`);
                continue;
              default:
                fault.stage = 1;
                this.forward(client, frame);
                continue;
            }
          }
          if (fault.stage === 1) {
            replyFault = null;
            if (fault.armed.action === 'truncate-after') {
              const bytes = fault.armed.options.bytes ?? 1;
              client.write(frame.subarray(0, bytes), () => closeBoth());
              fault.armed.fired(`sent ${bytes} byte(s) of the frame after the CommandComplete for ${fault.text}, then closed`);
              return;
            }
            if (isReadyForQuery(frame)) {
              for (const f of extra) this.forward(client, f);
              fault.armed.fired(`replaced the ReadyForQuery after ${fault.text} with ${extra.length} frame(s)`);
              continue;
            }
            // Not the ReadyForQuery: keep waiting for it.
            replyFault = fault;
          }
        }
        this.forward(client, frame);
      }
    });
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
  }
}
