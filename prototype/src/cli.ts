#!/usr/bin/env node
// chopmark: review and approve an agent's exact Postgres row changes.

import { userInfo } from 'node:os';
import { DEFAULT_PORT, DEFAULT_RETENTION_DAYS, defaultDir } from './config.js';
import { runInit } from './init.js';
import { ConsoleIo } from './prompt.js';
import { serve } from './serve.js';
import { VERSION } from './version.js';

const USAGE = `chopmark ${VERSION}: review and approve an agent's exact Postgres row changes.

Usage:
  chopmark init  [options]   set up roles, the chopmark schema, the passphrase and the configuration
  chopmark serve [options]   serve the MCP endpoint and the review page on localhost
  chopmark help | version

Common options:
  --dir <path>                       data directory (default ./.chopmark, or CHOPMARK_DIR)

init options:
  --tables <schema.table,...>        tables to give Chopmark (otherwise asked)
  --automatic <schema.table.column>  a column the database sets on every update (repeatable, or comma-separated)
  --acknowledge-trigger <schema.table.trigger>   acknowledge a row trigger by name (repeatable)
  --accept-unseen-effects <schema.table>         allow statement-level and constraint triggers (repeatable)
  --role-prefix <name>               names the roles <name>_reader and <name>_writer (default chopmark)
  --port <n>                         port for serve (default ${DEFAULT_PORT})
  --approver <label>                 name recorded on receipts (default: your user name)
  --retention-days <n>               keep decided changes this long (default ${DEFAULT_RETENTION_DAYS})
  --client claude                    write the MCP client configuration for Claude Code
  --client-config <path>             where to write it (default ./.mcp.json)
  --apply                            run the SQL without asking you to type "apply"
  --replace                          set up again over an existing configuration

serve options:
  --port <n>                         port (default: the one chosen at init, or CHOPMARK_PORT)

Environment:
  CHOPMARK_DATABASE_URL   connection string for init (otherwise a hidden prompt)
  CHOPMARK_PASSPHRASE     approval passphrase for init (otherwise a hidden prompt)
  CHOPMARK_DIR            data directory
  CHOPMARK_PORT           port for serve
  CHOPMARK_LIMIT_*        override a limit, for example CHOPMARK_LIMIT_MAX_ROWS=100
`;

class UsageError extends Error {}

interface Parsed {
  command: string;
  values: Map<string, string[]>;
  flags: Set<string>;
}

const VALUE_OPTIONS = new Set([
  'dir',
  'tables',
  'automatic',
  'acknowledge-trigger',
  'accept-unseen-effects',
  'role-prefix',
  'port',
  'approver',
  'retention-days',
  'client',
  'client-config',
]);
const FLAG_OPTIONS = new Set(['apply', 'replace']);

function parse(argv: string[]): Parsed {
  const [command = 'help', ...rest] = argv;
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) throw new UsageError(`Unexpected argument ${JSON.stringify(arg)}.`);
    let name = arg.slice(2);
    let value: string | undefined;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (FLAG_OPTIONS.has(name)) {
      if (value !== undefined) throw new UsageError(`--${name} takes no value.`);
      flags.add(name);
    } else if (VALUE_OPTIONS.has(name)) {
      if (value === undefined) {
        value = rest[++i];
        if (value === undefined) throw new UsageError(`--${name} needs a value.`);
      }
      values.set(name, [...(values.get(name) ?? []), value]);
    } else {
      throw new UsageError(`Unknown option --${name}.`);
    }
  }
  return { command, values, flags };
}

function list(parsed: Parsed, name: string): string[] {
  return (parsed.values.get(name) ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
}

function single(parsed: Parsed, name: string): string | undefined {
  const all = parsed.values.get(name);
  if (all && all.length > 1) throw new UsageError(`--${name} was given more than once.`);
  return all?.[0];
}

function number(text: string | undefined, name: string): number | undefined {
  if (text === undefined) return undefined;
  if (!/^[0-9]+$/.test(text) || Number(text) <= 0) throw new UsageError(`${name} must be a positive whole number.`);
  return Number(text);
}

function port(text: string | undefined, name: string): number | undefined {
  const n = number(text, name);
  if (n !== undefined && n > 65535) throw new UsageError(`${name} must be at most 65535.`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parse(argv);
  const dir = single(parsed, 'dir') ?? defaultDir();
  switch (parsed.command) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(USAGE);
      return 0;
    case 'version':
    case '--version':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'init': {
      const client = single(parsed, 'client');
      if (client !== undefined && client !== 'claude') throw new UsageError('--client supports only "claude" in this version.');
      const tables = parsed.values.has('tables') ? list(parsed, 'tables') : undefined;
      return runInit(
        {
          dir,
          cwd: process.cwd(),
          databaseUrl: process.env.CHOPMARK_DATABASE_URL || undefined,
          passphrase: process.env.CHOPMARK_PASSPHRASE || undefined,
          tables,
          automatic: list(parsed, 'automatic'),
          acknowledgeTriggers: list(parsed, 'acknowledge-trigger'),
          acceptUnseenEffects: list(parsed, 'accept-unseen-effects'),
          rolePrefix: single(parsed, 'role-prefix') ?? 'chopmark',
          port: port(single(parsed, 'port'), '--port') ?? DEFAULT_PORT,
          approver: single(parsed, 'approver') ?? userInfo().username,
          retentionDays: number(single(parsed, 'retention-days'), '--retention-days') ?? DEFAULT_RETENTION_DAYS,
          client,
          clientConfig: single(parsed, 'client-config'),
          apply: parsed.flags.has('apply'),
          replace: parsed.flags.has('replace'),
        },
        new ConsoleIo(),
      );
    }
    case 'serve': {
      const chosenPort = port(single(parsed, 'port') ?? (process.env.CHOPMARK_PORT || undefined), '--port');
      const running = await serve({ dir, port: chosenPort, out: (line) => process.stdout.write(line + '\n') });
      await new Promise<void>((resolveStop) => {
        const stop = () => {
          process.stdout.write('Stopping.\n');
          void running.close().finally(() => resolveStop());
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return 0;
    }
    default:
      throw new UsageError(`Unknown command ${JSON.stringify(parsed.command)}.`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`chopmark: ${error.message}\nRun "chopmark help" for usage.\n`);
      process.exit(2);
    }
    process.stderr.write(`chopmark: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
