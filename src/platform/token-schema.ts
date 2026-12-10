import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { users } from '../db/schema';

export const accessTokenScope = pgEnum('access_token_scope', ['read', 'write']);

export const accessTokens = pgTable(
  'access_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    scope: accessTokenScope('scope').notNull().default('read'),
    tokenHash: text('token_hash').notNull().unique(),
    encryptedToken: text('encrypted_token'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    budgetWindowAt: timestamp('budget_window_at', { withTimezone: true }),
    budgetUsed: integer('budget_used').notNull().default(0),
  },
  (t) => [index('access_tokens_user_id_idx').on(t.userId)],
);

export const accessTokenAudits = pgTable(
  'access_token_audits',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tokenId: uuid('token_id')
      .notNull()
      .references(() => accessTokens.id, { onDelete: 'cascade' }),
    tool: text('tool').notNull(),
    success: boolean('success').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    index('access_token_audits_token_id_idx').on(t.tokenId),
    index('access_token_audits_occurred_at_idx').on(t.occurredAt),
  ],
);
