// Chopmark's own configuration and data directory.
//
// Layout:
//   <dir>/.gitignore     "*", so the directory is never committed by accident
//   <dir>/config.json    connection strings for Chopmark's two roles, hashes, settings (mode 0600)
//   <dir>/changes/       one JSON file per change: proposal, images, approval, receipt (mode 0600)

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseIdentity, TableSettings } from './catalog.js';
import type { PassphraseHash } from './passphrase.js';

export interface Limits {
  /** Most rows one change may touch. */
  maxRows: number;
  /** Largest size, in bytes, of a change's before and after images together. */
  maxImageBytes: number;
  readMaxRows: number;
  readMaxBytes: number;
  readTimeoutMs: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  recoveryLockTimeoutMs: number;
  recoveryIntervalMs: number;
  passphraseMaxFailures: number;
  passphraseWindowSeconds: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxRows: 500,
  maxImageBytes: 4 * 1024 * 1024,
  readMaxRows: 1000,
  readMaxBytes: 1024 * 1024,
  readTimeoutMs: 5000,
  lockTimeoutMs: 3000,
  statementTimeoutMs: 15000,
  recoveryLockTimeoutMs: 1000,
  recoveryIntervalMs: 2000,
  passphraseMaxFailures: 5,
  passphraseWindowSeconds: 600,
};

export interface Config {
  version: 1;
  createdAt: string;
  database: DatabaseIdentity;
  readerUrl: string;
  writerUrl: string;
  roles: { reader: string; writer: string };
  tables: TableSettings[];
  port: number;
  /** SHA-256 of the agent's bearer token. The token itself is given to the MCP client only. */
  tokenSha256: string;
  passphrase: PassphraseHash;
  approverLabel: string;
  retentionDays: number;
  limits: Limits;
}

export const DEFAULT_PORT = 7420;
export const DEFAULT_RETENTION_DAYS = 30;

export function defaultDir(): string {
  return resolve(process.env.CHOPMARK_DIR || join(process.cwd(), '.chopmark'));
}

export function configPath(dir: string): string {
  return join(dir, 'config.json');
}

export function changesDir(dir: string): string {
  return join(dir, 'changes');
}

export function ensureDataDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  mkdirSync(changesDir(dir), { recursive: true, mode: 0o700 });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '# Chopmark data: connection strings and row images. Never commit.\n*\n', { mode: 0o600 });
}

/** Writes a file so that readers never see half of it. */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, path);
}

export function saveConfig(dir: string, config: Config): void {
  ensureDataDir(dir);
  writeFileAtomic(configPath(dir), JSON.stringify(config, null, 2) + '\n');
}

export function loadConfig(dir: string): Config {
  const path = configPath(dir);
  if (!existsSync(path)) {
    throw new Error(`No Chopmark configuration at ${path}. Run "chopmark init" first, or pass --dir.`);
  }
  const config = JSON.parse(readFileSync(path, 'utf8')) as Config;
  if (config.version !== 1) throw new Error(`Unknown configuration version in ${path}.`);
  config.limits = limitsWithEnvironment({ ...DEFAULT_LIMITS, ...(config.limits ?? {}) });
  return config;
}

/** The environment variable that overrides a limit: maxImageBytes -> CHOPMARK_LIMIT_MAX_IMAGE_BYTES. */
export function limitVariable(name: keyof Limits): string {
  return 'CHOPMARK_LIMIT_' + name.replace(/[A-Z]/g, (c) => '_' + c).toUpperCase();
}

/** Applies CHOPMARK_LIMIT_* environment variables (positive whole numbers) over the given limits. */
export function limitsWithEnvironment(base: Limits, env: NodeJS.ProcessEnv = process.env): Limits {
  const out: Limits = { ...base };
  for (const name of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const raw = env[limitVariable(name)];
    if (raw === undefined || raw === '') continue;
    if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0) throw new Error(`${limitVariable(name)} must be a positive whole number.`);
    out[name] = Number(raw);
  }
  return out;
}
