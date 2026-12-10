import { z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { channels, users } from '../db/schema';

const frequency = z.enum(['daily', 'weekly', 'monthly']);
const calendarDate = z.iso.date().refine((value) => !value.startsWith('0000-'), {
  message: '年份必须大于 0',
});

export type PlanFrequency = z.infer<typeof frequency>;

export function validFrequencyDay(frequency: PlanFrequency, day: number | null) {
  if (frequency === 'daily') return day === null;
  return (
    day !== null && Number.isInteger(day) && day >= 1 && day <= (frequency === 'weekly' ? 7 : 31)
  );
}

const planTerms = z.strictObject({
  channelId: z.uuid().toLowerCase(),
  fundCode: z.string().regex(/^\d{6}$/),
  amount: z
    .string()
    .regex(/^\d{1,16}(\.\d{1,2})?$/)
    .refine((value) => /[1-9]/.test(value), {
      message: '定投金额必须大于 0',
    })
    .openapi({ example: '100.00' }),
  frequency,
  frequencyDay: z
    .number()
    .int()
    .min(1)
    .max(31)
    .optional()
    .openapi({ description: '每日省略；每周为 ISO 星期 1–7；每月为 1–31，超过月末则取月末' }),
  active: z.boolean().optional().openapi({ description: '新建时省略为 true' }),
  startDate: calendarDate.optional().openapi({ description: '新建时省略为上海当前日期' }),
  feeRate: z
    .string()
    .regex(/^(0(\.\d{1,6})?|1(\.0{1,6})?)$/)
    .optional()
    .openapi({ example: '0.0015', description: '0–1 的费率比值，最多 6 位小数；新建时省略为 0' }),
});

export const createPlanSchema = planTerms
  .refine((terms) => validFrequencyDay(terms.frequency, terms.frequencyDay ?? null), {
    path: ['frequencyDay'],
    message: '每日省略日期；每周使用 ISO 星期 1–7；每月使用日期 1–31',
  })
  .openapi('RecurringPlanCreate');

export const updatePlanSchema = planTerms
  .partial()
  .extend({ frequencyDay: planTerms.shape.frequencyDay.nullable() })
  .openapi('RecurringPlanUpdate');

export const planSchema = z
  .object({
    id: z.uuid(),
    channelId: z.uuid(),
    fundCode: z.string(),
    amount: z.string(),
    frequency,
    frequencyDay: z.number().int().nullable(),
    active: z.boolean(),
    startDate: z.iso.date(),
    feeRate: z.string(),
    nextRunDate: z.iso.date().nullable(),
  })
  .openapi('RecurringPlan');

export const recurringPlans = pgTable(
  'recurring_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    fundCode: text('fund_code').notNull(),
    amount: numeric('amount', { precision: 24, scale: 2 }).notNull(),
    frequency: text('frequency').$type<PlanFrequency>().notNull(),
    frequencyDay: integer('frequency_day'),
    active: boolean('active').notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    feeRate: numeric('fee_rate', { precision: 9, scale: 6 }).notNull(),
    // The next nominal date. The trading calendar resolves its actual execution date.
    cursorDate: date('cursor_date', { mode: 'string' }),
    retryAfter: timestamp('retry_after', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('recurring_plans_user_idx').on(t.userId, t.createdAt, t.id),
    index('recurring_plans_channel_idx').on(t.channelId),
    index('recurring_plans_due_idx')
      .on(t.cursorDate, t.id)
      .where(sql`${t.active}`),
    check(
      'recurring_plans_frequency_day_check',
      sql`(${t.frequency} = 'daily' AND ${t.frequencyDay} IS NULL)
        OR (${t.frequency} = 'weekly' AND ${t.frequencyDay} IS NOT NULL AND ${t.frequencyDay} BETWEEN 1 AND 7)
        OR (${t.frequency} = 'monthly' AND ${t.frequencyDay} IS NOT NULL AND ${t.frequencyDay} BETWEEN 1 AND 31)`,
    ),
    check('recurring_plans_amount_check', sql`${t.amount} > 0`),
    check('recurring_plans_fee_rate_check', sql`${t.feeRate} BETWEEN 0 AND 1`),
  ],
);

/** Separate periods may roll onto the same trading date. A cancelled buy keeps its receipt. */
export const recurringPlanRuns = pgTable(
  'recurring_plan_runs',
  {
    planId: uuid('plan_id')
      .notNull()
      .references(() => recurringPlans.id, { onDelete: 'cascade' }),
    periodKey: text('period_key').notNull(),
  },
  (t) => [primaryKey({ columns: [t.planId, t.periodKey] })],
);
