import { char, jsonb, pgTable, primaryKey, uuid, varchar } from 'drizzle-orm/pg-core';
import { accessTokens } from '../platform/token-schema';

/** The token already identifies its owner and keeps retry keys isolated by account and token. */
export const mcpWriteRequests = pgTable(
  'mcp_write_requests',
  {
    tokenId: uuid('token_id')
      .notNull()
      .references(() => accessTokens.id, { onDelete: 'cascade' }),
    requestId: varchar('request_id', { length: 128 }).notNull(),
    operation: varchar('operation', { length: 64 }).notNull(),
    fingerprint: char('fingerprint', { length: 64 }).notNull(),
    result: jsonb('result').$type<Record<string, unknown>>(),
  },
  (table) => [primaryKey({ columns: [table.tokenId, table.requestId] })],
);
