// The MongoDB tests' own small client: OP_MSG framing and SCRAM-SHA-256 login over node:net or
// node:tls, nothing else. Test-only, no package (ASSUMPTIONS.md, H1: the `mongodb` npm driver
// is an open decision for the owner; these tests need none, and `TestMongo` is the one place a
// driver would plug in, pinned and test-only, if the owner chooses one).
//
// Why our own: the tests must send exact bytes (documents with duplicate keys or deprecated
// types, inserted "by hand" as an owner might) and read exact bytes back (the precondition is
// a byte comparison), which a driver that turns documents into JavaScript objects cannot do.
//
// The framing follows MongoDB's OP_MSG documentation (manual/reference/mongodb-wire-protocol/):
// header (messageLength, requestID, responseTo, opCode 2013), flagBits, one body section
// (kind 0) and any document sequences (kind 1). SCRAM follows RFC 5802 and RFC 7677, with
// MongoDB's saslStart and saslContinue commands. Passwords here are ASCII, so no SASLprep.

import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { arr, bin, bool, decode, doc, encode, get, i32, i64, plain, rawOf, str, uuid, type Field, type Value } from './bson.ts';

export const OP_MSG = 2013;

export interface Sequence {
  id: string;
  docs: Buffer[];
}

/** One OP_MSG frame: header, flags, the body section, and document sequences. */
export function frameMsg(requestId: number, body: Buffer, sequences: Sequence[] = [], flags = 0, responseTo = 0): Buffer {
  const parts: Buffer[] = [Buffer.from([0]), body];
  for (const s of sequences) {
    const id = Buffer.concat([Buffer.from(s.id, 'utf8'), Buffer.from([0])]);
    const docs = Buffer.concat(s.docs);
    const size = Buffer.alloc(4);
    size.writeInt32LE(4 + id.length + docs.length);
    parts.push(Buffer.from([1]), size, id, docs);
  }
  const sections = Buffer.concat(parts);
  const header = Buffer.alloc(20);
  header.writeInt32LE(20 + sections.length, 0);
  header.writeInt32LE(requestId, 4);
  header.writeInt32LE(responseTo, 8);
  header.writeInt32LE(OP_MSG, 12);
  header.writeUInt32LE(flags, 16);
  return Buffer.concat([header, sections]);
}

export interface Frame {
  length: number;
  requestId: number;
  responseTo: number;
  opCode: number;
  flags: number;
  body: Buffer | null;
  sequences: Sequence[];
}

/** Reads one whole frame (OP_MSG fully; any other op code: the header only). */
export function parseFrame(buf: Buffer): Frame {
  const f: Frame = { length: buf.readInt32LE(0), requestId: buf.readInt32LE(4), responseTo: buf.readInt32LE(8), opCode: buf.readInt32LE(12), flags: 0, body: null, sequences: [] };
  if (f.opCode !== OP_MSG) return f;
  f.flags = buf.readUInt32LE(16);
  let at = 20;
  const end = f.flags & 1 ? f.length - 4 : f.length;
  while (at < end) {
    const kind = buf[at]!;
    if (kind === 0) {
      const n = buf.readInt32LE(at + 1);
      f.body = Buffer.from(buf.subarray(at + 1, at + 1 + n));
      at += 1 + n;
    } else if (kind === 1) {
      const size = buf.readInt32LE(at + 1);
      const idEnd = buf.indexOf(0, at + 5);
      const id = buf.subarray(at + 5, idEnd).toString('utf8');
      const docs: Buffer[] = [];
      let d = idEnd + 1;
      while (d < at + 1 + size) {
        const n = buf.readInt32LE(d);
        docs.push(Buffer.from(buf.subarray(d, d + n)));
        d += n;
      }
      f.sequences.push({ id, docs });
      at += 1 + size;
    } else {
      throw new Error(`OP_MSG section kind ${kind}`);
    }
  }
  return f;
}

/** The name of the command a body holds (its first key). */
export function commandName(body: Buffer): string {
  const end = body.indexOf(0, 5);
  return body.subarray(5, end).toString('utf8');
}

/** Splits a byte stream into frames. */
export class FrameReader {
  private buffered = Buffer.alloc(0);
  private waiting: ((f: Buffer) => void)[] = [];
  private failed: Error | null = null;
  private rejecters: ((e: Error) => void)[] = [];
  private ready: Buffer[] = [];

  constructor(socket: Socket) {
    socket.on('data', (d: Buffer) => this.push(d));
    const fail = (e: Error) => {
      this.failed = e;
      for (const r of this.rejecters) r(e);
      this.waiting = [];
      this.rejecters = [];
    };
    socket.on('close', () => fail(new Error('the connection closed')));
    socket.on('error', (e) => fail(e));
  }

  /** Feeds bytes; returns whole frames as they complete. */
  push(d: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, d]);
    while (this.buffered.length >= 4) {
      const n = this.buffered.readInt32LE(0);
      if (n < 16 || this.buffered.length < n) break;
      const frame = Buffer.from(this.buffered.subarray(0, n));
      this.buffered = this.buffered.subarray(n);
      const w = this.waiting.shift();
      this.rejecters.shift();
      if (w) w(frame);
      else this.ready.push(frame);
    }
  }

  next(): Promise<Buffer> {
    const r = this.ready.shift();
    if (r) return Promise.resolve(r);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolveFrame, reject) => {
      this.waiting.push(resolveFrame);
      this.rejecters.push(reject);
    });
  }
}

export class CommandError extends Error {
  readonly code: number;
  readonly codeName: string;
  readonly labels: string[];
  readonly reply: Field[];
  constructor(reply: Field[]) {
    const msg = String(plain(get(reply, 'errmsg')) ?? 'command failed');
    super(msg);
    this.reply = reply;
    this.code = Number(plain(get(reply, 'code')) ?? 0);
    this.codeName = String(plain(get(reply, 'codeName')) ?? '');
    const labels = get(reply, 'errorLabels');
    this.labels = labels && labels.t === 'array' ? labels.v.map((l) => String(plain(l))) : [];
  }
}

export interface ConnectOptions {
  host?: string;
  port: number;
  user?: string;
  password?: string;
  authSource?: string;
  /** Verified TLS: the authority's certificate, and the name to check (default: host). */
  tls?: { ca: Buffer; servername?: string };
  /** Leave the connection unauthenticated (the localhost exception). */
  noAuth?: boolean;
}

/** One connection of the test's own, every document read as its exact bytes. */
export class TestMongo {
  private readonly socket: Socket;
  private readonly frames: FrameReader;
  private nextId = 1;

  private constructor(socket: Socket) {
    this.socket = socket;
    this.frames = new FrameReader(socket);
  }

  static async connect(o: ConnectOptions): Promise<TestMongo> {
    const host = o.host ?? '127.0.0.1';
    const socket = await new Promise<Socket>((resolveSocket, reject) => {
      const s = o.tls
        ? tlsConnect({ host, port: o.port, ca: o.tls.ca, servername: o.tls.servername ?? host, rejectUnauthorized: true }, () => resolveSocket(s))
        : netConnect({ host, port: o.port }, () => resolveSocket(s));
      s.once('error', reject);
    });
    socket.on('error', () => {});
    const m = new TestMongo(socket);
    if (!o.noAuth && o.user) await m.login(o.user, o.password ?? '', o.authSource ?? 'admin');
    return m;
  }

  /** Sends a command and returns the reply, whatever it says. */
  async send(db: string, fields: Field[], sequences: Sequence[] = []): Promise<Field[]> {
    const id = this.nextId++;
    this.socket.write(frameMsg(id, encode([...fields, ['$db', str(db)]]), sequences));
    const reply = parseFrame(await this.frames.next());
    if (reply.responseTo !== id || !reply.body) throw new Error(`a reply to ${reply.responseTo}, not to ${id}`);
    return decode(reply.body);
  }

  /** Sends a command; throws CommandError unless the reply is ok: 1 without a write error. */
  async run(db: string, fields: Field[], sequences: Sequence[] = []): Promise<Field[]> {
    const reply = await this.send(db, fields, sequences);
    if (Number(plain(get(reply, 'ok'))) !== 1) throw new CommandError(reply);
    const writeErrors = get(reply, 'writeErrors');
    if (writeErrors && writeErrors.t === 'array' && writeErrors.v.length > 0) {
      const first = writeErrors.v[0]!;
      throw new CommandError(first.t === 'doc' ? first.v : reply);
    }
    return reply;
  }

  private async login(user: string, password: string, authSource: string): Promise<void> {
    const nonce = randomBytes(18).toString('base64');
    const bare = `n=${user.replaceAll('=', '=3D').replaceAll(',', '=2C')},r=${nonce}`;
    const start = await this.run(authSource, [
      ['saslStart', i32(1)],
      ['mechanism', str('SCRAM-SHA-256')],
      ['payload', bin(0, Buffer.from(`n,,${bare}`))],
      ['options', doc(['skipEmptyExchange', bool(true)])],
    ]);
    const serverFirst = payloadOf(start);
    const { clientFinal, serverSignature } = scramClientFinal(password, bare, serverFirst);
    const done = await this.run(authSource, [['saslContinue', i32(1)], ['conversationId', get(start, 'conversationId')!], ['payload', bin(0, Buffer.from(clientFinal))]]);
    const v = /^v=([A-Za-z0-9+/=]+)$/.exec(payloadOf(done))?.[1];
    if (!v || !timingSafeEqual(Buffer.from(v, 'base64'), serverSignature)) throw new Error('the server did not prove it knows the password');
    if (plain(get(done, 'done')) !== true) {
      await this.run(authSource, [['saslContinue', i32(1)], ['conversationId', get(start, 'conversationId')!], ['payload', bin(0, Buffer.alloc(0))]]);
    }
  }

  /** Inserts documents given as exact bytes (a document sequence: the server gets these bytes). */
  async insertRaw(db: string, collection: string, docs: Buffer[]): Promise<void> {
    await this.run(db, [['insert', str(collection)], ['ordered', bool(true)]], [{ id: 'documents', docs }]);
  }

  /** Every document of a find, as its exact bytes, in the order the server sends them. */
  async findRaw(db: string, collection: string, filter: Field[] = [], extra: Field[] = []): Promise<Buffer[]> {
    const out: Buffer[] = [];
    let reply = await this.run(db, [['find', str(collection)], ['filter', doc(...filter)], ...extra]);
    for (;;) {
      const cursor = get(reply, 'cursor');
      if (!cursor || cursor.t !== 'doc') throw new Error('no cursor');
      const batch = get(cursor.v, 'firstBatch') ?? get(cursor.v, 'nextBatch');
      if (batch && batch.t === 'array') for (const d of batch.v) out.push(rawOf(d));
      const id = get(cursor.v, 'id');
      if (!id || (id.t === 'int64' && id.v === 0n)) return out;
      reply = await this.run(db, [['getMore', id], ['collection', str(collection)]]);
    }
  }

  /** One document by `_id`, as its exact bytes, or null. */
  async byId(db: string, collection: string, id: Value): Promise<Buffer | null> {
    const found = await this.findRaw(db, collection, [['_id', id]]);
    return found[0] ?? null;
  }

  async count(db: string, collection: string, filter: Field[] = []): Promise<number> {
    const reply = await this.run(db, [['count', str(collection)], ['query', doc(...filter)]]);
    return Number(plain(get(reply, 'n')));
  }

  /** A session of the test's own, for a transaction that holds documents. */
  session(): TestSession {
    return new TestSession(this);
  }

  close(): Promise<void> {
    return new Promise((r) => {
      this.socket.once('close', () => r());
      this.socket.end();
      setTimeout(() => {
        this.socket.destroy();
        r();
      }, 500);
    });
  }
}

/** A logical session with one transaction at a time, numbered from 1. */
export class TestSession {
  readonly lsid: Value = doc(['id', uuid(randomUUID())]);
  private txnNumber = 0n;
  private started = false;
  private readonly m: TestMongo;
  constructor(m: TestMongo) {
    this.m = m;
  }

  /** Starts a transaction; the next run() carries startTransaction. */
  start(): void {
    this.txnNumber += 1n;
    this.started = false;
  }

  run(db: string, fields: Field[], sequences: Sequence[] = []): Promise<Field[]> {
    const extra: Field[] = [
      ['lsid', this.lsid],
      ['txnNumber', i64(this.txnNumber)],
      ['autocommit', bool(false)],
    ];
    if (!this.started) {
      extra.push(['startTransaction', bool(true)], ['readConcern', doc(['level', str('snapshot')])]);
      this.started = true;
    }
    return this.m.run(db, [...fields, ...extra], sequences);
  }

  commit(): Promise<Field[]> {
    return this.m.run('admin', [['commitTransaction', i32(1)], ['lsid', this.lsid], ['txnNumber', i64(this.txnNumber)], ['autocommit', bool(false)], ['writeConcern', doc(['w', str('majority')])]]);
  }

  abort(): Promise<Field[]> {
    return this.m.run('admin', [['abortTransaction', i32(1)], ['lsid', this.lsid], ['txnNumber', i64(this.txnNumber)], ['autocommit', bool(false)]]);
  }
}

function payloadOf(reply: Field[]): string {
  const p = get(reply, 'payload');
  if (!p || p.t !== 'binary') throw new Error('no SASL payload');
  return p.v.toString('utf8');
}

/** RFC 5802 for SCRAM-SHA-256 (RFC 7677): the client-final message and the signature the server must send. */
export function scramClientFinal(password: string, clientFirstBare: string, serverFirst: string): { clientFinal: string; serverSignature: Buffer; iterations: number } {
  const m = /^r=([^,]+),s=([^,]+),i=(\d+)$/.exec(serverFirst);
  if (!m) throw new Error(`server-first-message: ${serverFirst}`);
  const [, nonce, salt, iterationsText] = m;
  const clientNonce = /,r=(.+)$/.exec(clientFirstBare)![1]!;
  if (!nonce!.startsWith(clientNonce) || nonce === clientNonce) throw new Error('the server nonce is not built on the client nonce');
  const iterations = Number(iterationsText);
  if (iterations < 4096) throw new Error(`${iterations} iterations`);
  const salted = pbkdf2Sync(password, Buffer.from(salt!, 'base64'), iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const withoutProof = `c=biws,r=${nonce}`;
  const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
  const clientSignature = createHmac('sha256', storedKey).update(authMessage).digest();
  const proof = Buffer.from(clientKey.map((b, i) => b ^ clientSignature[i]!));
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  const serverSignature = createHmac('sha256', serverKey).update(authMessage).digest();
  return { clientFinal: `${withoutProof},p=${proof.toString('base64')}`, serverSignature, iterations };
}

/** The server's side of SCRAM-SHA-256, for the fake server: from the password, salt and iterations. */
export function scramServerKeys(password: string, salt: Buffer, iterations: number): { storedKey: Buffer; serverKey: Buffer } {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return {
    storedKey: createHash('sha256').update(createHmac('sha256', salted).update('Client Key').digest()).digest(),
    serverKey: createHmac('sha256', salted).update('Server Key').digest(),
  };
}

export { arr };
