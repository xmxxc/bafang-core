import { z } from 'zod';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Clock } from '../clock';
import type { Db } from '../db';
import { mcpWrite, type Pat, type Transaction } from './idempotency';
import { toolResult } from './results';
import { invalidToolArguments } from './validation';

const requestId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]{1,128}$/)
  .describe('Unique key for this write. Use the same key and arguments only when retrying.');
const MAX_OFFSET = 10_000;
export const pageSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(MAX_OFFSET).default(0),
});

export function pageResult<T>(rows: T[], limit: number, offset: number) {
  const nextOffset = offset + limit;
  return {
    items: rows.slice(0, limit),
    nextOffset: rows.length > limit && nextOffset <= MAX_OFFSET ? nextOffset : null,
  };
}

type ToolHandler = {
  definition: Tool;
  call(args: unknown, pat: Pat): Promise<CallToolResult>;
};

export function createToolRegistry(db: Db, clock: Clock) {
  const tools = new Map<string, ToolHandler>();

  function register<S extends z.ZodObject>(
    name: string,
    description: string,
    schema: S,
    annotations: Tool['annotations'],
    execute: (input: z.output<S>, pat: Pat) => Promise<CallToolResult>,
  ) {
    const inputSchema = z.toJSONSchema(schema, {
      io: 'input',
      target: 'draft-07',
    });
    tools.set(name, {
      definition: {
        name,
        description,
        inputSchema: inputSchema as Tool['inputSchema'],
        annotations,
      },
      async call(args, pat) {
        const input = schema.safeParse(args ?? {});
        if (!input.success) throw invalidToolArguments(inputSchema, input.error.issues);
        return execute(input.data, pat);
      },
    });
  }

  return {
    tools,
    read<S extends z.ZodObject>(
      name: string,
      description: string,
      schema: S,
      execute: (input: z.output<S>, userId: string) => Promise<object>,
      openWorldHint = false,
    ) {
      register(
        name,
        description,
        schema,
        { readOnlyHint: true, openWorldHint },
        async (args, pat) => toolResult(await execute(args, pat.userId)),
      );
    },
    write<S extends z.ZodObject>(
      name: string,
      description: string,
      schema: S,
      execute: (input: z.output<S>, pat: Pat, tx: Transaction) => Promise<object>,
      annotations: { destructiveHint?: boolean; openWorldHint?: boolean } = {},
    ) {
      register(
        name,
        description,
        (schema as z.ZodObject).safeExtend({ requestId }).strict(),
        { readOnlyHint: false, idempotentHint: true, openWorldHint: false, ...annotations },
        async ({ requestId, ...payload }, pat) =>
          mcpWrite(db, clock, pat, name, requestId as string, payload, (tx) =>
            execute(payload as z.output<S>, pat, tx),
          ),
      );
    },
  };
}

export type ToolRegistry = ReturnType<typeof createToolRegistry>;
