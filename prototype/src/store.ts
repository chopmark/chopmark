// Changes in the local data directory: one JSON file per change.
// Files are read from disk on every access, so the directory is the only state.

import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { changesDir, ensureDataDir, writeFileAtomic } from './config.js';
import { FINAL_STATUSES, type Change, type Status } from './model.js';

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isChangeId(value: unknown): value is string {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export class ChangeStore {
  constructor(private readonly dir: string) {
    ensureDataDir(dir);
  }

  private path(id: string): string {
    if (!isChangeId(id)) throw new Error('Not a change id.');
    return join(changesDir(this.dir), `${id}.json`);
  }

  get(id: string): Change | null {
    if (!isChangeId(id)) return null;
    const path = this.path(id);
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as Change;
  }

  save(change: Change): void {
    writeFileAtomic(this.path(change.id), JSON.stringify(change, null, 2) + '\n');
  }

  list(): Change[] {
    const out: Change[] = [];
    for (const name of readdirSync(changesDir(this.dir))) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!isChangeId(id)) continue;
      const change = this.get(id);
      if (change) out.push(change);
    }
    out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return out;
  }

  withStatus(status: Status): Change[] {
    return this.list().filter((c) => c.status === status);
  }

  /** Removes changes whose final status is older than the retention period. Pending and unknown changes are kept. */
  sweep(retentionDays: number, now = Date.now()): number {
    let removed = 0;
    for (const change of this.list()) {
      if (!FINAL_STATUSES.has(change.status)) continue;
      if (now - Date.parse(change.updatedAt) > retentionDays * 86_400_000) {
        rmSync(this.path(change.id), { force: true });
        removed++;
      }
    }
    return removed;
  }
}
