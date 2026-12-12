// Passwords for Chopmark's database roles.
//
// The password is random and goes only into Chopmark's configuration. The
// server receives a SCRAM-SHA-256 verifier instead of the password, so the
// password never appears in the server's statement log.

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';

export function randomPassword(): string {
  return randomBytes(32).toString('base64url');
}

export function scramVerifier(password: string, iterations = 4096): string {
  if (!/^[A-Za-z0-9_-]+$/.test(password)) throw new Error('Role passwords must be base64url text.');
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}
