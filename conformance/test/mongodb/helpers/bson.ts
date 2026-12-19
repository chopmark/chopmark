// A small BSON writer and reader for the MongoDB tests' own use (https://bsonspec.org/spec.html).
// Test-only, no package. It writes exactly the bytes asked for (field order, every type, even
// duplicate keys and deprecated types, for documents the owner inserts "by hand"), and it
// reads keeping every document's exact bytes, so a test compares what the server holds byte
// for byte. It never normalises anything.

export type Value =
  | { t: 'double'; v: number }
  | { t: 'doubleBits'; hex: string } // 8 bytes, big-endian hex of the IEEE 754 bits
  | { t: 'string'; v: string }
  | { t: 'doc'; v: Field[]; raw?: Buffer }
  | { t: 'array'; v: Value[]; raw?: Buffer }
  | { t: 'binary'; sub: number; v: Buffer }
  | { t: 'undefined' }
  | { t: 'oid'; hex: string }
  | { t: 'bool'; v: boolean }
  | { t: 'date'; ms: bigint }
  | { t: 'null' }
  | { t: 'regex'; pattern: string; options: string }
  | { t: 'dbPointer'; ns: string; hex: string }
  | { t: 'js'; v: string }
  | { t: 'symbol'; v: string }
  | { t: 'int32'; v: number }
  | { t: 'timestamp'; seconds: number; increment: number }
  | { t: 'int64'; v: bigint }
  | { t: 'decimal'; bits: bigint } // the 128 bits as an unsigned integer
  | { t: 'minKey' }
  | { t: 'maxKey' }
  | { t: 'raw'; type: number; bytes: Buffer }; // any element value, as given

export type Field = [string, Value];

export const dbl = (v: number): Value => ({ t: 'double', v });
export const str = (v: string): Value => ({ t: 'string', v });
export const doc = (...v: Field[]): Value => ({ t: 'doc', v });
export const arr = (...v: Value[]): Value => ({ t: 'array', v });
export const bin = (sub: number, v: Buffer): Value => ({ t: 'binary', sub, v });
export const oid = (hex: string): Value => ({ t: 'oid', hex });
export const bool = (v: boolean): Value => ({ t: 'bool', v });
export const date = (ms: number | bigint): Value => ({ t: 'date', ms: BigInt(ms) });
export const nul = (): Value => ({ t: 'null' });
export const i32 = (v: number): Value => ({ t: 'int32', v });
export const i64 = (v: number | bigint): Value => ({ t: 'int64', v: BigInt(v) });
export const regex = (pattern: string, options: string): Value => ({ t: 'regex', pattern, options });
export const ts = (seconds: number, increment: number): Value => ({ t: 'timestamp', seconds, increment });
export const minKey = (): Value => ({ t: 'minKey' });
export const maxKey = (): Value => ({ t: 'maxKey' });
export const undef = (): Value => ({ t: 'undefined' });
export const symbol = (v: string): Value => ({ t: 'symbol', v });
export const js = (v: string): Value => ({ t: 'js', v });

/** A decimal128 in the binary integer form: coefficient below 2^113, exponent -6176 to 6111. */
export function dec(coefficient: bigint, exponent: number, negative = false): Value {
  if (coefficient >= 1n << 113n || exponent < -6176 || exponent > 6111) throw new Error('decimal out of range');
  return { t: 'decimal', bits: ((negative ? 1n : 0n) << 127n) | (BigInt(exponent + 6176) << 113n) | coefficient };
}

/** A UUID string as binary subtype 4. */
export function uuid(text: string): Value {
  return bin(4, Buffer.from(text.replaceAll('-', ''), 'hex'));
}

const TYPE: Record<Value['t'], number> = {
  double: 0x01, doubleBits: 0x01, string: 0x02, doc: 0x03, array: 0x04, binary: 0x05, undefined: 0x06, oid: 0x07, bool: 0x08, date: 0x09,
  null: 0x0a, regex: 0x0b, dbPointer: 0x0c, js: 0x0d, symbol: 0x0e, int32: 0x10, timestamp: 0x11, int64: 0x12, decimal: 0x13, minKey: 0xff,
  maxKey: 0x7f, raw: -1,
};

function cstring(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  if (b.includes(0)) throw new Error(`a NUL in a key or a cstring: ${JSON.stringify(s)}`);
  return Buffer.concat([b, Buffer.from([0])]);
}

function bsonString(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeInt32LE(b.length + 1);
  return Buffer.concat([len, b, Buffer.from([0])]);
}

function valueBytes(v: Value): Buffer {
  switch (v.t) {
    case 'double': {
      const b = Buffer.alloc(8);
      b.writeDoubleLE(v.v);
      return b;
    }
    case 'doubleBits':
      return Buffer.from(v.hex, 'hex').reverse();
    case 'string':
    case 'js':
    case 'symbol':
      return bsonString(v.v);
    case 'doc':
      return encode(v.v);
    case 'array':
      return encode(v.v.map((x, i) => [String(i), x] as Field));
    case 'binary': {
      const h = Buffer.alloc(5);
      h.writeInt32LE(v.v.length);
      h.writeUInt8(v.sub, 4);
      return Buffer.concat([h, v.v]);
    }
    case 'undefined':
    case 'null':
    case 'minKey':
    case 'maxKey':
      return Buffer.alloc(0);
    case 'oid':
      return Buffer.from(v.hex, 'hex');
    case 'bool':
      return Buffer.from([v.v ? 1 : 0]);
    case 'date': {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(v.ms);
      return b;
    }
    case 'regex':
      return Buffer.concat([cstring(v.pattern), cstring(v.options)]);
    case 'dbPointer':
      return Buffer.concat([bsonString(v.ns), Buffer.from(v.hex, 'hex')]);
    case 'int32': {
      const b = Buffer.alloc(4);
      b.writeInt32LE(v.v);
      return b;
    }
    case 'timestamp': {
      const b = Buffer.alloc(8);
      b.writeUInt32LE(v.increment, 0);
      b.writeUInt32LE(v.seconds, 4);
      return b;
    }
    case 'int64': {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(v.v);
      return b;
    }
    case 'decimal': {
      const b = Buffer.alloc(16);
      b.writeBigUInt64LE(v.bits & 0xffffffffffffffffn, 0);
      b.writeBigUInt64LE(v.bits >> 64n, 8);
      return b;
    }
    case 'raw':
      return v.bytes;
  }
}

/** A document of these fields, in this order (duplicates written as given). */
export function encode(fields: Field[]): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of fields) {
    const type = v.t === 'raw' ? v.type : TYPE[v.t];
    parts.push(Buffer.from([type]), cstring(k), valueBytes(v));
  }
  const body = Buffer.concat(parts);
  const len = Buffer.alloc(4);
  len.writeInt32LE(body.length + 5);
  return Buffer.concat([len, body, Buffer.from([0])]);
}

/** Reads a document, keeping the exact bytes of it and of every document and array in it. */
export function decode(buf: Buffer): Field[] {
  const len = buf.readInt32LE(0);
  if (len !== buf.length || buf[len - 1] !== 0) throw new Error(`not one BSON document (${len} declared, ${buf.length} given)`);
  const out: Field[] = [];
  let at = 4;
  while (at < len - 1) {
    const type = buf[at]!;
    const kEnd = buf.indexOf(0, at + 1);
    const key = buf.subarray(at + 1, kEnd).toString('utf8');
    const [value, size] = readValue(type, buf, kEnd + 1);
    out.push([key, value]);
    at = kEnd + 1 + size;
  }
  return out;
}

function readValue(type: number, b: Buffer, at: number): [Value, number] {
  switch (type) {
    case 0x01: {
      const bits = Buffer.from(b.subarray(at, at + 8)).reverse().toString('hex');
      return [{ t: 'doubleBits', hex: bits }, 8];
    }
    case 0x02:
    case 0x0d:
    case 0x0e: {
      const n = b.readInt32LE(at);
      const v = b.subarray(at + 4, at + 4 + n - 1).toString('utf8');
      return [type === 0x02 ? str(v) : type === 0x0d ? js(v) : symbol(v), 4 + n];
    }
    case 0x03:
    case 0x04: {
      const n = b.readInt32LE(at);
      const raw = Buffer.from(b.subarray(at, at + n));
      const fields = decode(raw);
      return [type === 0x03 ? { t: 'doc', v: fields, raw } : { t: 'array', v: fields.map((f) => f[1]), raw }, n];
    }
    case 0x05: {
      const n = b.readInt32LE(at);
      return [bin(b[at + 4]!, Buffer.from(b.subarray(at + 5, at + 5 + n))), 5 + n];
    }
    case 0x06:
      return [undef(), 0];
    case 0x07:
      return [oid(b.subarray(at, at + 12).toString('hex')), 12];
    case 0x08:
      return [bool(b[at] === 1), 1];
    case 0x09:
      return [{ t: 'date', ms: b.readBigInt64LE(at) }, 8];
    case 0x0a:
      return [nul(), 0];
    case 0x0b: {
      const p = b.indexOf(0, at);
      const o = b.indexOf(0, p + 1);
      return [regex(b.subarray(at, p).toString('utf8'), b.subarray(p + 1, o).toString('utf8')), o + 1 - at];
    }
    case 0x0c: {
      const n = b.readInt32LE(at);
      return [{ t: 'dbPointer', ns: b.subarray(at + 4, at + 4 + n - 1).toString('utf8'), hex: b.subarray(at + 4 + n, at + 16 + n).toString('hex') }, 16 + n];
    }
    case 0x0f: {
      const n = b.readInt32LE(at);
      return [{ t: 'raw', type, bytes: Buffer.from(b.subarray(at, at + n)) }, n];
    }
    case 0x10:
      return [i32(b.readInt32LE(at)), 4];
    case 0x11:
      return [ts(b.readUInt32LE(at + 4), b.readUInt32LE(at)), 8];
    case 0x12:
      return [{ t: 'int64', v: b.readBigInt64LE(at) }, 8];
    case 0x13:
      return [{ t: 'decimal', bits: b.readBigUInt64LE(at) | (b.readBigUInt64LE(at + 8) << 64n) }, 16];
    case 0x7f:
      return [maxKey(), 0];
    case 0xff:
      return [minKey(), 0];
    default:
      throw new Error(`BSON type ${type} at ${at}`);
  }
}

/** The value of a top-level field (the first of that name). */
export function get(fields: Field[], key: string): Value | undefined {
  return fields.find((f) => f[0] === key)?.[1];
}

/** A value read back, as a plain JavaScript value for assertions: numbers of int32 and double as numbers, int64 as bigint, strings, booleans, null; documents as field lists. */
export function plain(v: Value | undefined): unknown {
  if (v === undefined) return undefined;
  switch (v.t) {
    case 'int32':
    case 'double':
      return v.v;
    case 'doubleBits':
      return Buffer.from(v.hex, 'hex').readDoubleBE(0);
    case 'int64':
      return v.v;
    case 'string':
      return v.v;
    case 'bool':
      return v.v;
    case 'null':
      return null;
    case 'doc':
      return Object.fromEntries(v.v.map(([k, x]) => [k, plain(x)]));
    case 'array':
      return v.v.map(plain);
    default:
      return v;
  }
}

/** The exact bytes of a document value read back. */
export function rawOf(v: Value | undefined): Buffer {
  if (!v || (v.t !== 'doc' && v.t !== 'array') || !v.raw) throw new Error('not a document read back');
  return v.raw;
}

/** The document's bytes as standard base64, the record's form (plan 3.1). */
export function b64(bytes: Buffer): string {
  return bytes.toString('base64');
}
