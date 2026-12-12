// The agent's tools over MCP (design section 3). Read and propose only:
// there is no tool that writes.

import { createMcpHandler, McpServer, type CallToolResult, type McpHttpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { Refusal } from './preview.js';
import type { ChangeService } from './service.js';
import { VERSION } from './version.js';

const INSTRUCTIONS =
  'Chopmark lets you read a Postgres database and propose exact row updates. You cannot write: a person reviews every change ' +
  'cell by cell on a local page and approves it there. Start with describe. Values are Postgres text; null is distinct from empty text. ' +
  'After propose, give the person the review address and follow the change with status.';

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function refused(error: unknown): CallToolResult {
  const message = error instanceof Refusal ? error.message : `Chopmark failed: ${error instanceof Error ? error.message : String(error)}`;
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function run(step: () => Promise<unknown> | unknown): Promise<CallToolResult> {
  try {
    return ok(await step());
  } catch (error) {
    return refused(error);
  }
}

const operationSchema = z.object({
  key: z.record(z.string(), z.string()).describe('The row: every primary key column, mapped to its exact Postgres text.'),
  set: z.record(z.string(), z.string().nullable()).describe('Columns to change, mapped to the new Postgres text, or null for NULL.'),
});

export function buildMcpServer(service: ChangeService): McpServer {
  const server = new McpServer({ name: 'chopmark', version: VERSION }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'describe',
    {
      title: 'Describe the tables',
      description:
        'The tables Chopmark was given: columns, types, primary keys, which columns can be changed, and for each table whether Chopmark supports changing it and why not.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(() => service.describe()),
  );

  server.registerTool(
    'read',
    {
      title: 'Read with one SELECT',
      description:
        'Runs one SELECT (or VALUES) in a read-only transaction as a role that can only read the given tables, with a time limit and a size limit. ' +
        'Returns each column with its type and every cell as Postgres text or null.',
      inputSchema: z.object({ sql: z.string().describe('One SELECT statement.') }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ sql }) => run(() => service.read(sql)),
  );

  server.registerTool(
    'propose',
    {
      title: 'Propose a change',
      description:
        'Proposes updates to existing rows of one table: for each row (by primary key), set these cells to these texts. Up to 500 rows, one operation per row, ' +
        'plus one sentence of reason. Chopmark previews the change in a transaction it rolls back and shows the exact before and after text of every changed cell. ' +
        'Nothing is written until a person approves on the review page. Returns the change id, the preview and the review address.',
      inputSchema: z.object({
        table: z.string().describe('The table, as "schema.table".'),
        reason: z.string().describe('One sentence: why this change.'),
        operations: z.array(operationSchema).describe('One entry per row.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ table, reason, operations }) => run(() => service.propose({ table, reason, operations })),
  );

  server.registerTool(
    'status',
    {
      title: 'Status of a change',
      description:
        'The status of a change: pending, approved, applied, rejected, stale, not applied, or unknown (the reply to COMMIT was lost; Chopmark resolves it ' +
        'to applied or not applied once it is certain). Includes the reason and, once approved, the receipt.',
      inputSchema: z.object({ change_id: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ change_id }) => run(() => service.status(change_id)),
  );

  server.registerTool(
    'propose_undo',
    {
      title: 'Propose to undo an applied change',
      description:
        'Proposes a new change that puts back the asked cells of an applied change. Offered only while the rows still hold exactly what that change wrote. ' +
        'The undo is itself reviewed and approved by a person.',
      inputSchema: z.object({ change_id: z.string(), reason: z.string().describe('One sentence: why undo it.') }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ change_id, reason }) => run(() => service.proposeUndo(change_id, reason)),
  );

  return server;
}

export function createMcpEndpoint(service: ChangeService): McpHttpHandler {
  return createMcpHandler(() => buildMcpServer(service), { onerror: () => {} });
}
