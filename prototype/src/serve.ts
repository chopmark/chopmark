// chopmark serve: holds the connection strings, serves MCP and the review page
// on the loopback address, and resolves unknown outcomes in the background.

import { identityDifference, readIdentity, tableLabel, compatibility, readTable } from './catalog.js';
import { loadConfig } from './config.js';
import { closeQuietly, describeError, openConnection } from './db.js';
import { createMcpEndpoint } from './mcp.js';
import { ChangeService } from './service.js';
import { startWebServer, type WebServer } from './web.js';

export interface ServeOptions {
  dir: string;
  port?: number;
  out: (line: string) => void;
}

export interface RunningServe {
  web: WebServer;
  close(): Promise<void>;
}

export async function serve(options: ServeOptions): Promise<RunningServe> {
  const config = loadConfig(options.dir);
  const port = options.port ?? config.port;

  // Both roles must log in, and the database must be the one init saw.
  const reader = await openConnection(config.readerUrl, { purpose: 'serve check' }).catch((error: unknown) => {
    throw new Error(`Could not connect as ${config.roles.reader}: ${describeError(error)}`);
  });
  const summary: string[] = [];
  try {
    const identity = await readIdentity(reader, config.readerUrl);
    const difference = identityDifference(config.database, identity);
    if (difference) throw new Error(`This is not the database Chopmark was set up for: ${difference}.`);
    for (const settings of config.tables) {
      const compat = compatibility(await readTable(reader, settings.schema, settings.name), settings);
      summary.push(compat.supported ? tableLabel(settings.schema, settings.name) : `${tableLabel(settings.schema, settings.name)} (unsupported: ${compat.reasons.join('; ')})`);
    }
  } finally {
    await closeQuietly(reader);
  }
  const writer = await openConnection(config.writerUrl, { purpose: 'serve check' }).catch((error: unknown) => {
    throw new Error(`Could not connect as ${config.roles.writer}: ${describeError(error)}`);
  });
  await closeQuietly(writer);

  const baseUrl = `http://localhost:${port}`;
  const service = new ChangeService(config, options.dir, baseUrl);
  const interrupted = service.markInterrupted();
  const removed = service.store.sweep(config.retentionDays);

  const mcp = createMcpEndpoint(service);
  const web = await startWebServer(config, service, mcp, { port });

  options.out(`Connected: ${config.database.label} / ${summary.join(', ') || '(no tables)'}`);
  if (interrupted > 0) options.out(`${interrupted} change(s) were being applied when Chopmark last stopped; their outcome is unknown until recovery finishes.`);
  if (removed > 0) options.out(`Removed ${removed} decided change(s) older than ${config.retentionDays} days.`);
  options.out(`MCP endpoint: ${baseUrl}/mcp (bearer token required)`);
  // Printed last: it means the server is ready.
  options.out(`Review page: ${baseUrl}`);

  let recovering = false;
  const recover = async () => {
    if (recovering) return;
    recovering = true;
    try {
      await service.recoverUnknown();
    } catch (error) {
      process.stderr.write(`chopmark: recovery failed: ${describeError(error)}\n`);
    } finally {
      recovering = false;
    }
  };
  void recover();
  const recoveryTimer = setInterval(() => void recover(), config.limits.recoveryIntervalMs);
  const sweepTimer = setInterval(() => service.store.sweep(config.retentionDays), 60 * 60 * 1000);

  return {
    web,
    close: async () => {
      clearInterval(recoveryTimer);
      clearInterval(sweepTimer);
      await web.close();
      await mcp.close();
    },
  };
}
