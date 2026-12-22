// A fake MongoDB server for login and topology tests that need no real server (engines plan
// 8.3: MG-L-02, MG-L-18). It speaks OP_MSG on 127.0.0.1, answers `hello` as it is told to (a
// replica set primary, a secondary, a standalone server, a mongos), and runs SCRAM-SHA-256 as
// a server would, or with one fault: a wrong signature, no signature, too few iterations, a
// nonce not built on the client's, only SCRAM-SHA-1 offered, only PLAIN offered. It records
// every command it receives, so a test can say what Chopmark sent after the login went wrong
// (it must be nothing).

import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { arr, bin, bool, decode, dbl, doc, encode, get, i32, i64, str, type Field } from './bson.ts';
import { commandName, frameMsg, parseFrame, scramServerKeys } from './wire.ts';

export type LoginFault = 'none' | 'wrong-signature' | 'no-signature' | 'few-iterations' | 'foreign-nonce' | 'sha1-only' | 'plain-only';
export type Role = 'primary' | 'secondary' | 'standalone' | 'mongos';

export interface FakeOptions {
  user: string;
  password: string;
  role?: Role;
  login?: LoginFault;
  setName?: string;
}

export interface Received {
  connection: number;
  command: string;
  body: Field[];
}

export class FakeMongo {
  port = 0;
  readonly received: Received[] = [];
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private connections = 0;
  private readonly o: FakeOptions;

  constructor(o: FakeOptions) {
    this.o = o;
  }

  start(): Promise<number> {
    return new Promise((r) => {
      this.server = createServer((s) => this.handle(s));
      this.server.listen(0, '127.0.0.1', () => {
        const a = this.server!.address();
        this.port = typeof a === 'object' && a ? a.port : 0;
        r(this.port);
      });
    });
  }

  /** The commands received on every connection after the given one, in order. */
  commandsAfter(name: string): string[] {
    const i = this.received.findIndex((x) => x.command === name);
    return i < 0 ? [] : this.received.slice(i + 1).map((x) => x.command);
  }

  private hello(body: Field[]): Field[] {
    const role = this.o.role ?? 'primary';
    const f: Field[] = [];
    if (role === 'mongos') f.push(['msg', str('isdbgrid')]);
    if (role === 'primary' || role === 'secondary') {
      f.push(['setName', str(this.o.setName ?? 'rs0')], ['hosts', arr(str(`127.0.0.1:${this.port}`))]);
    }
    f.push(['isWritablePrimary', bool(role !== 'secondary')], ['secondary', bool(role === 'secondary')]);
    f.push(['maxBsonObjectSize', i32(16 * 1024 * 1024)], ['maxMessageSizeBytes', i32(48_000_000)], ['maxWriteBatchSize', i32(100_000)]);
    f.push(['localTime', { t: 'date', ms: BigInt(Date.now()) }], ['logicalSessionTimeoutMinutes', i32(30)], ['minWireVersion', i32(0)], ['maxWireVersion', i32(25)]);
    if (get(body, 'saslSupportedMechs')) {
      const login = this.o.login ?? 'none';
      const mechs = login === 'sha1-only' ? ['SCRAM-SHA-1'] : login === 'plain-only' ? ['PLAIN'] : ['SCRAM-SHA-256', 'SCRAM-SHA-1'];
      f.push(['saslSupportedMechs', arr(...mechs.map(str))]);
    }
    f.push(['ok', dbl(1)]);
    return f;
  }

  private handle(socket: Socket): void {
    const connection = ++this.connections;
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    const salt = randomBytes(16);
    const iterations = (this.o.login ?? 'none') === 'few-iterations' ? 1024 : 15000;
    const keys = scramServerKeys(this.o.password, salt, iterations);
    let authMessageStart = '';
    let serverFirst = '';
    let buffered = Buffer.alloc(0);
    const reply = (requestId: number, fields: Field[]) => socket.write(frameMsg(1000 + requestId, encode(fields), [], 0, requestId));
    socket.on('data', (d: Buffer) => {
      buffered = Buffer.concat([buffered, d]);
      while (buffered.length >= 4 && buffered.length >= buffered.readInt32LE(0)) {
        const n = buffered.readInt32LE(0);
        const frame = parseFrame(Buffer.from(buffered.subarray(0, n)));
        buffered = buffered.subarray(n);
        if (!frame.body) continue;
        const name = commandName(frame.body);
        const body = decode(frame.body);
        this.received.push({ connection, command: name, body });
        const login = this.o.login ?? 'none';
        if (name === 'hello' || name === 'isMaster' || name === 'ismaster') {
          reply(frame.requestId, this.hello(body));
        } else if (name === 'saslStart') {
          const mechanism = get(body, 'mechanism');
          if (login === 'sha1-only' || login === 'plain-only' || !mechanism || mechanism.t !== 'string' || mechanism.v !== 'SCRAM-SHA-256') {
            reply(frame.requestId, [['ok', dbl(0)], ['errmsg', str('Received authentication for mechanism SCRAM-SHA-256 which is not enabled')], ['code', i32(334)], ['codeName', str('MechanismUnavailable')]]);
            continue;
          }
          const payload = get(body, 'payload');
          const clientFirst = payload && payload.t === 'binary' ? payload.v.toString('utf8') : '';
          const bare = clientFirst.replace(/^n,,/, '');
          const clientNonce = /r=([^,]+)/.exec(bare)?.[1] ?? '';
          const nonce = login === 'foreign-nonce' ? randomBytes(18).toString('base64') : clientNonce + randomBytes(18).toString('base64');
          serverFirst = `r=${nonce},s=${salt.toString('base64')},i=${iterations}`;
          authMessageStart = `${bare},${serverFirst}`;
          reply(frame.requestId, [['conversationId', i32(1)], ['done', bool(false)], ['payload', bin(0, Buffer.from(serverFirst))], ['ok', dbl(1)]]);
        } else if (name === 'saslContinue') {
          const payload = get(body, 'payload');
          const clientFinal = payload && payload.t === 'binary' ? payload.v.toString('utf8') : '';
          if (!clientFinal) {
            reply(frame.requestId, [['conversationId', i32(1)], ['done', bool(true)], ['payload', bin(0, Buffer.alloc(0))], ['ok', dbl(1)]]);
            continue;
          }
          const withoutProof = clientFinal.replace(/,p=[^,]+$/, '');
          const proof = Buffer.from(/,p=([^,]+)$/.exec(clientFinal)?.[1] ?? '', 'base64');
          const authMessage = `${authMessageStart},${withoutProof}`;
          const clientSignature = createHmac('sha256', keys.storedKey).update(authMessage).digest();
          const clientKey = Buffer.from(proof.map((b, i) => b ^ clientSignature[i]!));
          const good = proof.length === 32 && timingSafeEqual(createHash('sha256').update(clientKey).digest(), keys.storedKey);
          if (!good) {
            reply(frame.requestId, [['ok', dbl(0)], ['errmsg', str('Authentication failed.')], ['code', i32(18)], ['codeName', str('AuthenticationFailed')]]);
            continue;
          }
          let v = createHmac('sha256', keys.serverKey).update(authMessage).digest();
          if (login === 'wrong-signature') v = Buffer.from(v.map((b) => b ^ 0x5a));
          const out = login === 'no-signature' ? Buffer.alloc(0) : Buffer.from(`v=${v.toString('base64')}`);
          reply(frame.requestId, [['conversationId', i32(1)], ['done', bool(true)], ['payload', bin(0, out)], ['ok', dbl(1)]]);
        } else if (name === 'buildInfo') {
          reply(frame.requestId, [['version', str('8.0.4')], ['ok', dbl(1)]]);
        } else {
          // Anything else is answered plainly, and recorded: the tests look at what came.
          reply(frame.requestId, [['ok', dbl(1)], ['cursor', doc(['id', i64(0)], ['ns', str('shop.orders')], ['firstBatch', arr()])]]);
        }
      }
    });
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
