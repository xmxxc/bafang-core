import { z } from '@hono/zod-openapi';
import { jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from '../db/schema';

export const importBatchId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/);
const externalId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/);
const decimal = (integer: number, scale: number, signed = false) =>
  z.string().regex(new RegExp(`^${signed ? '-?' : ''}\\d{1,${integer}}(?:\\.\\d{1,${scale}})?$`));
const money = decimal(18, 2);
const shares = decimal(18, 4);
const price = decimal(18, 4);
const fee = decimal(1, 6).refine((value) => Number(value) <= 1, '费率必须在 0 到 1 之间');
const day = z.iso.date().refine((value) => !value.startsWith('0000-'), '日期年份必须大于零');
const instant = z.iso
  .datetime({ offset: true })
  .refine(
    (value) => !value.startsWith('0000-') && Number.isFinite(Date.parse(value)),
    '时间不合法',
  );
const fundCode = z.string().regex(/^\d{6}$/);
const incomplete = z.strictObject({
  externalId,
  unsupportedReason: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .refine((value) => !value.includes('\0')),
});

const channel = z.strictObject({
  externalId,
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => !value.includes('\0')),
  existingChannelId: z.uuid().toLowerCase().optional(),
});
const position = z.strictObject({
  externalId,
  channelExternalId: externalId,
  fundCode,
  shares,
  totalCost: money,
  snapshotDate: day,
  realizedGain: decimal(18, 2, true).optional(),
  realizedGainCost: money.optional(),
});
const trade = z.strictObject({
  externalId,
  positionExternalId: externalId,
  kind: z.enum(['buy', 'sell', 'transferOut', 'transferIn']),
  status: z.enum(['pending', 'confirmed']),
  submittedDate: day.optional(),
  beforeCutoff: z.boolean().optional(),
  applicationDate: day.optional(),
  settlementDate: day.optional(),
  amount: money.optional(),
  shares: shares.optional(),
  feeRate: fee.optional(),
  confirmedNav: price.optional(),
  confirmedShares: shares.optional(),
  includedInSnapshot: z.literal(true).optional(),
});
const watch = z.strictObject({
  externalId,
  kind: z.enum(['fund', 'index']),
  code: z
    .string()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9._-]+$/),
  anchorPrice: price.optional(),
  anchorDate: day.optional(),
  anchorAt: instant.optional(),
  platform: z.string().trim().min(1).max(80).optional(),
});
const plan = z.strictObject({
  externalId,
  channelExternalId: externalId.optional(),
  fundCode,
  amount: money,
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  frequencyDay: z.number().int().min(1).max(31).optional(),
  active: z.boolean(),
  startDate: day,
  feeRate: fee,
});
export const importKinds = [
  'channels',
  'positions',
  'trades',
  'watchlist',
  'recurringPlans',
] as const;
const recordGroups = z
  .strictObject({
    channels: z.array(z.union([channel, incomplete])).max(100),
    positions: z.array(z.union([position, incomplete])).max(100),
    trades: z.array(z.union([trade, incomplete])).max(100),
    watchlist: z.array(z.union([watch, incomplete])).max(100),
    recurringPlans: z.array(z.union([plan, incomplete])).max(100),
  })
  .refine(
    (records) => importKinds.reduce((size, kind) => size + records[kind].length, 0) <= 100,
    '单批最多 100 条记录',
  );
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export const importEnvelope = z
  .strictObject({
    version: z.literal(1),
    sourceId: importBatchId,
    batchId: importBatchId,
    records: recordGroups,
  })
  .openapi('StudioImportEnvelope');

export const importCommit = importEnvelope.extend({ digest }).openapi('StudioImportCommit');

const identity = z.object({ kind: z.enum(importKinds), externalId });
const accepted = identity.extend({
  action: z.enum(['create', 'link', 'alreadyImported']),
  targetId: z.string().optional(),
});
const problem = identity.extend({
  code: z.string(),
  reason: z.string(),
  targetId: z.string().optional(),
});
export const importReport = z
  .object({
    version: z.literal(1),
    batchId: importBatchId,
    sourceId: importBatchId,
    digest,
    status: z.enum(['previewed', 'committed']),
    accepted: z.array(accepted),
    conflicts: z.array(problem),
    unsupported: z.array(problem),
    committedAt: z.iso.datetime().nullable(),
  })
  .openapi('StudioImportReport');

export type ImportEnvelope = z.infer<typeof importEnvelope>;
export type ImportReport = z.infer<typeof importReport>;
export type ImportKind = (typeof importKinds)[number];
export type CompleteRecord<K extends ImportKind> = Exclude<
  ImportEnvelope['records'][K][number],
  z.infer<typeof incomplete>
>;

export const importBatches = pgTable(
  'import_batches',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    batchId: text('batch_id').notNull(),
    contentHash: text('content_hash').notNull(),
    report: jsonb('report').$type<ImportReport>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.batchId] })],
);

export const importRecords = pgTable(
  'import_records',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sourceId: text('source_id').notNull(),
    kind: text('kind').$type<ImportKind>().notNull(),
    externalId: text('external_id').notNull(),
    contentHash: text('content_hash').notNull(),
    targetId: text('target_id').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.sourceId, table.kind, table.externalId] }),
  ],
);
