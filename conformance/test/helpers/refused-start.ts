// Starts serve where it must refuse to start (privilege-prose.test.ts).

import assert from 'node:assert/strict';
import { runCli, type CliResult } from './chopmark.ts';

/** What serve printed when it ended by itself; the case fails when it starts and keeps running. */
export async function serveRefuses(projectDir: string, dataDir: string, port: number): Promise<CliResult> {
  const result = await runCli(['serve', '--dir', dataDir, '--port', String(port)], { cwd: projectDir, timeoutMs: 20_000 }).catch((error: Error) => ({ code: -1, stdout: '', stderr: String(error) }));
  if (result.code === -1) assert.fail(`serve started and kept running: ${result.stderr.slice(0, 600)}`);
  return result;
}
