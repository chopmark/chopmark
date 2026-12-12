// The approval passphrase, stored only as a slow salted hash (scrypt).

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export interface PassphraseHash {
  algorithm: 'scrypt';
  N: number;
  r: number;
  p: number;
  keyLength: number;
  salt: string;
  hash: string;
}

export const MIN_PASSPHRASE_LENGTH = 12;

/** Cost parameters: N = 2^17, r = 8, p = 1 (about 128 MiB and a fraction of a second per attempt). */
const DEFAULT_COST = { N: 2 ** 17, r: 8, p: 1, keyLength: 32 };

function derive(passphrase: string, salt: Buffer, cost: { N: number; r: number; p: number; keyLength: number }): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    scrypt(passphrase.normalize('NFC'), salt, cost.keyLength, { N: cost.N, r: cost.r, p: cost.p, maxmem: 256 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolvePromise(key);
    });
  });
}

export async function hashPassphrase(passphrase: string): Promise<PassphraseHash> {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`The passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  const salt = randomBytes(16);
  const key = await derive(passphrase, salt, DEFAULT_COST);
  return { algorithm: 'scrypt', ...DEFAULT_COST, salt: salt.toString('base64'), hash: key.toString('base64') };
}

export async function verifyPassphrase(passphrase: string, stored: PassphraseHash): Promise<boolean> {
  if (stored.algorithm !== 'scrypt') return false;
  const expected = Buffer.from(stored.hash, 'base64');
  const key = await derive(passphrase, Buffer.from(stored.salt, 'base64'), stored);
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** Counts failed attempts in a sliding window and refuses all attempts while too many have failed. */
export class AttemptLimiter {
  private failures: number[] = [];

  constructor(private readonly maxFailures: number, private readonly windowMs: number) {}

  private prune(now: number): void {
    this.failures = this.failures.filter((at) => now - at < this.windowMs);
  }

  /** Seconds to wait before another attempt is allowed, or 0. */
  retryAfterSeconds(now = Date.now()): number {
    this.prune(now);
    if (this.failures.length < this.maxFailures) return 0;
    const oldest = this.failures[0]!;
    return Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
  }

  recordFailure(now = Date.now()): void {
    this.failures.push(now);
  }
}
