// A fault proxy between Chopmark and a MongoDB server, reading OP_MSG frames in both
// directions (engines plan 8.3: MG-L-09, MG-L-13, MG-L-14, MG-L-23, the commit-reply and
// lost-answer twins). It listens on 127.0.0.1 and forwards every frame unchanged, recording
// the command name, session id and transaction number of each request. A test arms one fault
// at a time, for the first request whose command is the one named:
//
//   drop-reply    the request reaches the server; its reply is thrown away and Chopmark's
//                 connection is cut (the commit happened; Chopmark never hears of it)
//   drop-request  the request never reaches the server; Chopmark's connection is cut
//   hold-request  the request waits in the proxy until the test releases it
//   hold-reply    the reply waits in the proxy until the test releases it
//
// Frames on one connection keep their order: a held frame holds the ones behind it.

import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { decode, dbl, encode, get, i32, str, type Field } from './bson.ts';
import { commandName, frameMsg, parseFrame } from './wire.ts';

/** `error-reply`: the request reaches the server; Chopmark gets, in place of its reply, an
 * error reply the test chose (set with `errorReply`), on a connection kept open. */
export type FaultKind = 'drop-reply' | 'drop-request' | 'hold-request' | 'hold-reply' | 'error-reply';

export interface Seen {
  command: string;
  /** The session id (lsid.id) as hex, when the request has one. */
  lsid: string | null;
  txnNumber: bigint | null;
  body: Field[];
  at: number;
}

interface Armed {
  kind: FaultKind;
  command: string;
  fired: boolean;
  arrivedResolve: () => void;
  releaseResolve: () => void;
  released: Promise<void>;
}

function splitter(onFrame: (f: Buffer) => void): (d: Buffer) => void {
  let buffered = Buffer.alloc(0);
  return (d: Buffer) => {
    buffered = Buffer.concat([buffered, d]);
    while (buffered.length >= 4) {
      const n = buffered.readInt32LE(0);
      if (n < 16 || buffered.length < n) return;
      onFrame(Buffer.from(buffered.subarray(0, n)));
      buffered = buffered.subarray(n);
    }
  };
}

export class MongoProxy {
  readonly targetPort: number;
  port = 0;
  readonly seen: Seen[] = [];
  private server: Server | null = null;
  private armed: Armed | null = null;
  private readonly sockets = new Set<Socket>();
  /** What an `error-reply` fault sends (default: a ShutdownInProgress error, code 91). */
  errorReply: Field[] = [['ok', dbl(0)], ['errmsg', str('injected by the test proxy')], ['code', i32(91)], ['codeName', str('ShutdownInProgress')]];

  constructor(targetPort: number) {
    this.targetPort = targetPort;
  }

  start(): Promise<number> {
    return new Promise((resolvePort) => {
      this.server = createServer((client) => this.handle(client));
      this.server.listen(0, '127.0.0.1', () => {
        const a = this.server!.address();
        this.port = typeof a === 'object' && a ? a.port : 0;
        resolvePort(this.port);
      });
    });
  }

  /** Arms one fault; `arrived` resolves when the request it names reaches the proxy. */
  arm(kind: FaultKind, command: string): { arrived: Promise<void>; release: () => void } {
    let arrivedResolve!: () => void;
    let releaseResolve!: () => void;
    const arrived = new Promise<void>((r) => (arrivedResolve = r));
    const released = new Promise<void>((r) => (releaseResolve = r));
    this.armed = { kind, command, fired: false, arrivedResolve, releaseResolve, released };
    return { arrived, release: () => releaseResolve() };
  }

  disarm(): void {
    this.armed?.releaseResolve();
    this.armed = null;
  }

  /** The requests seen with this command name, in order. */
  commands(name: string): Seen[] {
    return this.seen.filter((s) => s.command === name);
  }

  /** Cuts every connection now. */
  cutAll(): void {
    for (const s of this.sockets) s.destroy();
  }

  private handle(client: Socket): void {
    const upstream = netConnect({ host: '127.0.0.1', port: this.targetPort });
    this.sockets.add(client);
    this.sockets.add(upstream);
    client.on('error', () => {});
    upstream.on('error', () => {});
    const cut = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', () => {
      this.sockets.delete(client);
      upstream.destroy();
    });
    upstream.on('close', () => {
      this.sockets.delete(upstream);
      client.destroy();
    });
    const dropReplyTo = new Set<number>();
    const holdReplyTo = new Map<number, Promise<void>>();
    const replaceReplyTo = new Set<number>();
    let toServer: Promise<void> = Promise.resolve();
    let toClient: Promise<void> = Promise.resolve();
    client.on(
      'data',
      splitter((frame) => {
        toServer = toServer.then(async () => {
          const f = parseFrame(frame);
          let name = '';
          if (f.body) {
            name = commandName(f.body);
            const body = decode(f.body);
            const lsid = get(body, 'lsid');
            const idField = lsid && lsid.t === 'doc' ? get(lsid.v, 'id') : undefined;
            const txn = get(body, 'txnNumber');
            this.seen.push({ command: name, lsid: idField && idField.t === 'binary' ? idField.v.toString('hex') : null, txnNumber: txn && txn.t === 'int64' ? txn.v : null, body, at: Date.now() });
          }
          const a = this.armed;
          if (a && !a.fired && a.command === name) {
            a.fired = true;
            a.arrivedResolve();
            if (a.kind === 'drop-request') return cut();
            if (a.kind === 'hold-request') await a.released;
            if (a.kind === 'drop-reply') dropReplyTo.add(f.requestId);
            if (a.kind === 'hold-reply') holdReplyTo.set(f.requestId, a.released);
            if (a.kind === 'error-reply') replaceReplyTo.add(f.requestId);
          }
          if (!upstream.destroyed) upstream.write(frame);
        });
      }),
    );
    upstream.on(
      'data',
      splitter((frame) => {
        toClient = toClient.then(async () => {
          const responseTo = frame.readInt32LE(8);
          if (dropReplyTo.has(responseTo)) return cut();
          if (replaceReplyTo.has(responseTo)) {
            if (!client.destroyed) client.write(frameMsg(frame.readInt32LE(4), encode(this.errorReply), [], 0, responseTo));
            return;
          }
          const hold = holdReplyTo.get(responseTo);
          if (hold) await hold;
          if (!client.destroyed) client.write(frame);
        });
      }),
    );
  }

  async stop(): Promise<void> {
    this.disarm();
    this.cutAll();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
