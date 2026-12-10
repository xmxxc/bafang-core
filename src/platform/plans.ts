import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { z } from '@hono/zod-openapi';
import { AuthError } from '../auth/service';
import { shanghaiDate, type Clock } from '../clock';
import type { Db } from '../db';
import * as schema from '../db/schema';
import { formatFixed, parseFixed } from '../fixed-point';
import type { FundDetail, FundService } from '../market/funds';
import { UpstreamError } from '../market/upstream';
import { PositionError } from '../positions/service';
import { linkPendingSwitchIns } from '../positions/switch-targets';
import type { createTradeService } from '../positions/trades';
import type { TradingCalendar } from '../trading-calendar';
import { withLedgerActor } from './actor';
import { nominalDate, occurrence, tradingDate } from './plan-calendar';
import {
  recurringPlanRuns,
  recurringPlans,
  validFrequencyDay,
  type createPlanSchema,
  type planSchema,
  type updatePlanSchema,
} from './plan-schema';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type PlanRow = typeof recurringPlans.$inferSelect;
type ScheduleState = Pick<PlanRow, 'active' | 'frequency' | 'frequencyDay' | 'startDate'>;
type JobDatabase = Pick<Db, 'select' | 'update' | 'transaction'>;

export type Plan = z.infer<typeof planSchema>;
export type CreatePlanInput = z.infer<typeof createPlanSchema>;
export type UpdatePlanInput = z.infer<typeof updatePlanSchema>;

const BATCH_SIZE = 16;
const RETRY_MS = 5 * 60_000;
const TICK_TIMEOUT_MS = 20_000;
const { channels, positions, users } = schema;

export function createPlanService(deps: {
  db: Db | Transaction;
  funds: Pick<FundService, 'get'>;
  clock: Clock;
  calendar: TradingCalendar;
  trades?: Pick<ReturnType<typeof createTradeService>, 'create'>;
}) {
  const { db, funds, clock, calendar, trades } = deps;

  function view(row: PlanRow): Plan {
    return {
      id: row.id,
      channelId: row.channelId,
      fundCode: row.fundCode,
      amount: row.amount,
      frequency: row.frequency,
      frequencyDay: row.frequencyDay,
      active: row.active,
      startDate: row.startDate,
      feeRate: row.feeRate,
      nextRunDate: row.active && row.cursorDate ? tradingDate(row.cursorDate, calendar) : null,
    };
  }

  function planOwner(userId: string, id: string) {
    return and(eq(recurringPlans.userId, userId), eq(recurringPlans.id, id));
  }

  async function ownedPlan(database: Db | Transaction, userId: string, id: string) {
    const [plan] = await database.select().from(recurringPlans).where(planOwner(userId, id));
    if (!plan) throw new PositionError('not_found', '定投计划不存在', 404);
    return plan;
  }

  async function lockUser(tx: Transaction, userId: string, skipLocked = false) {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .for('update', skipLocked ? { skipLocked: true } : undefined);
    return user;
  }

  async function mutate<T>(userId: string, action: (tx: Transaction) => Promise<T>) {
    return db.transaction(async (tx) => {
      if (!(await lockUser(tx, userId))) throw new AuthError('unauthorized', '需要有效会话', 401);
      return action(tx);
    });
  }

  async function requireChannel(database: Db | Transaction, userId: string, channelId: string) {
    const [channel] = await database
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.userId, userId), eq(channels.id, channelId)));
    if (!channel) throw new PositionError('not_found', '渠道不存在', 404);
  }

  async function requireFund(code: string) {
    const fund = await funds.get(code);
    if (!fund) throw new PositionError('fund_not_found', '基金不存在', 404);
    if (fund.code !== code) throw new UpstreamError('bad_response', '基金规则与请求代码不一致');
    return fund;
  }

  function firstCursor(terms: ScheduleState, today: string) {
    if (!validFrequencyDay(terms.frequency, terms.frequencyDay)) {
      throw new PositionError(
        'validation_error',
        '每日不指定日期；每周使用 ISO 星期 1–7；每月使用日期 1–31',
        400,
      );
    }
    const effective = terms.startDate > today ? terms.startDate : today;
    return terms.active ? nominalDate(effective, terms) : null;
  }

  function isDue(now: Date, through: string) {
    return and(
      eq(recurringPlans.active, true),
      lte(recurringPlans.cursorDate, through),
      or(isNull(recurringPlans.retryAfter), lte(recurringPlans.retryAfter, now)),
    );
  }

  function eligibleCandidate(candidate: PlanRow, now: Date, through: string) {
    return and(
      planOwner(candidate.userId, candidate.id),
      isDue(now, through),
      eq(recurringPlans.cursorDate, candidate.cursorDate!),
      eq(recurringPlans.fundCode, candidate.fundCode),
    );
  }

  async function generate(
    jobDb: JobDatabase,
    candidate: PlanRow,
    fund: FundDetail,
    now: Date,
    through: string,
  ) {
    return jobDb.transaction(async (tx) => {
      // All position/ledger/channel changes lock the owner before touching dependent rows.
      if (!(await lockUser(tx, candidate.userId, true))) return false;
      const [plan] = await tx
        .select()
        .from(recurringPlans)
        .where(eligibleCandidate(candidate, now, through));
      if (!plan?.cursorDate) return false;
      const due = occurrence(plan.cursorDate, plan, calendar);
      if (!due) throw new Error('定投执行期间缺少交易日历覆盖');
      if (due.runDate > through) {
        // A long closure may roll many plans beyond today. Give other due rows a turn.
        await tx
          .update(recurringPlans)
          .set({ retryAfter: new Date(now.getTime() + RETRY_MS) })
          .where(planOwner(plan.userId, plan.id));
        return false;
      }
      const [receipt] = await tx
        .insert(recurringPlanRuns)
        .values({ planId: plan.id, periodKey: due.periodKey })
        .onConflictDoNothing()
        .returning({ planId: recurringPlanRuns.planId });

      if (receipt) {
        const { userId, channelId, fundCode } = plan;
        let [position] = await tx
          .select()
          .from(positions)
          .where(
            and(
              eq(positions.userId, userId),
              eq(positions.channelId, channelId),
              eq(positions.fundCode, fundCode),
            ),
          );
        if (!position) {
          [position] = await tx
            .insert(positions)
            .values({
              userId,
              channelId,
              fundCode,
              shares: '0',
              totalCost: '0',
              snapshotDate: due.runDate,
            })
            .returning();
          await linkPendingSwitchIns(tx, position!);
        }
        const trade = await withLedgerActor(
          { kind: 'recurring', id: plan.id, name: `定投计划 · ${fund.name}` },
          () =>
            trades!.create(
              userId,
              position!.id,
              {
                type: 'buy',
                amount: plan.amount,
                feeRate: plan.feeRate,
                submittedDate: due.runDate,
                beforeCutoff: true,
              },
              { transaction: tx, tPlusN: fund.settlement.tPlusN },
            ),
        );
        if (!calendar.hasCoverage?.(new Date(`${trade.settlementDate}T00:00:00+08:00`))) {
          throw new Error('定投确认日期缺少交易日历覆盖');
        }
      }

      await tx
        .update(recurringPlans)
        .set({ cursorDate: due.nextCursor, retryAfter: null })
        .where(planOwner(plan.userId, plan.id));
      return Boolean(receipt);
    });
  }

  async function runBatch(jobDb: JobDatabase, now: Date, through: string) {
    const due = await jobDb
      .select()
      .from(recurringPlans)
      .where(isDue(now, through))
      .orderBy(asc(recurringPlans.cursorDate), asc(recurringPlans.id))
      .limit(BATCH_SIZE);
    const fundLookups = new Map<string, Promise<FundDetail>>();
    for (const { fundCode } of due) {
      if (!fundLookups.has(fundCode)) fundLookups.set(fundCode, requireFund(fundCode));
    }
    // Start requests together, then keep database writes to one transaction at a time.
    const metadata = await Promise.allSettled(
      due.map(({ fundCode }) => fundLookups.get(fundCode)!),
    );
    let generated = 0;
    let failed = 0;
    for (const [index, plan] of due.entries()) {
      const fund = metadata[index]!;
      try {
        if (fund.status === 'rejected') throw fund.reason;
        if (await generate(jobDb, plan, fund.value, now, through)) generated++;
      } catch {
        failed++;
        // Guard the retry against progress made by another API instance.
        await jobDb
          .update(recurringPlans)
          .set({ retryAfter: new Date(clock.now().getTime() + RETRY_MS) })
          .where(eligibleCandidate(plan, now, through));
      }
    }
    return { generated, failed };
  }

  return {
    async list(userId: string, page?: { limit: number; offset: number }): Promise<Plan[]> {
      const query = db
        .select()
        .from(recurringPlans)
        .where(eq(recurringPlans.userId, userId))
        .orderBy(asc(recurringPlans.createdAt), asc(recurringPlans.id));
      const plans = await (page ? query.limit(page.limit).offset(page.offset) : query);
      return plans.map(view);
    },

    async create(userId: string, input: CreatePlanInput): Promise<Plan> {
      await requireChannel(db, userId, input.channelId);
      await requireFund(input.fundCode);
      return mutate(userId, async (tx) => {
        await requireChannel(tx, userId, input.channelId);
        const today = shanghaiDate(clock.now());
        const schedule = {
          active: input.active ?? true,
          frequency: input.frequency,
          frequencyDay: input.frequencyDay ?? null,
          startDate: input.startDate ?? today,
        };
        const [plan] = await tx
          .insert(recurringPlans)
          .values({
            userId,
            channelId: input.channelId,
            fundCode: input.fundCode,
            amount: formatFixed(parseFixed(input.amount, 2)!),
            feeRate: formatFixed(parseFixed(input.feeRate ?? '0', 6)!),
            ...schedule,
            cursorDate: firstCursor(schedule, today),
          })
          .returning();
        return view(plan!);
      });
    },

    async update(userId: string, id: string, input: UpdatePlanInput): Promise<Plan> {
      // Fund validation may need the network. Perform it before taking the owner lock.
      if (input.fundCode !== undefined) {
        const plan = await ownedPlan(db, userId, id);
        if (input.fundCode !== plan.fundCode) await requireFund(input.fundCode);
      }
      return mutate(userId, async (tx) => {
        const plan = await ownedPlan(tx, userId, id);
        const frequency = input.frequency ?? plan.frequency;
        const frequencyDay =
          input.frequencyDay !== undefined
            ? input.frequencyDay
            : frequency === plan.frequency
              ? plan.frequencyDay
              : null;
        const terms = {
          channelId: input.channelId ?? plan.channelId,
          fundCode: input.fundCode ?? plan.fundCode,
          amount:
            input.amount === undefined ? plan.amount : formatFixed(parseFixed(input.amount, 2)!),
          feeRate:
            input.feeRate === undefined ? plan.feeRate : formatFixed(parseFixed(input.feeRate, 6)!),
          frequency,
          frequencyDay,
          active: input.active ?? plan.active,
          startDate: input.startDate ?? plan.startDate,
        };
        if (
          (Object.keys(terms) as (keyof typeof terms)[]).every((key) => terms[key] === plan[key])
        ) {
          return view(plan);
        }
        if (terms.channelId !== plan.channelId) await requireChannel(tx, userId, terms.channelId);
        let cursorDate = firstCursor(terms, shanghaiDate(clock.now()));
        const next = cursorDate ? occurrence(cursorDate, terms, calendar) : null;
        if (next) {
          const [receipt] = await tx
            .select({ planId: recurringPlanRuns.planId })
            .from(recurringPlanRuns)
            .where(
              and(
                eq(recurringPlanRuns.planId, id),
                eq(recurringPlanRuns.periodKey, next.periodKey),
              ),
            );
          if (receipt) cursorDate = next.nextCursor;
        }
        const [updated] = await tx
          .update(recurringPlans)
          .set({ ...terms, cursorDate, retryAfter: null })
          .where(planOwner(userId, id))
          .returning();
        return view(updated!);
      });
    },

    async remove(userId: string, id: string): Promise<void> {
      await mutate(userId, async (tx) => {
        const [removed] = await tx
          .delete(recurringPlans)
          .where(planOwner(userId, id))
          .returning({ id: recurringPlans.id });
        if (!removed) throw new PositionError('not_found', '定投计划不存在', 404);
      });
    },

    async runDue() {
      if (!trades) throw new Error('定投任务缺少交易服务');
      if (!('$client' in db)) throw new Error('定投任务需要独立数据库连接');
      const now = clock.now();
      const through = tradingDate(shanghaiDate(now), calendar, -1);
      if (through === null) return { generated: 0, failed: 0 };

      const client = await db.$client.connect();
      let discarded = false;
      function discard() {
        if (discarded) return;
        discarded = true;
        // Closing the leased socket interrupts a stalled query and any open transaction.
        client.release(true);
      }
      client.on('error', discard);
      const timer = setTimeout(discard, TICK_TIMEOUT_MS);
      try {
        return await runBatch(drizzle(client, { schema }), now, through);
      } finally {
        clearTimeout(timer);
        client.off('error', discard);
        if (!discarded) client.release();
      }
    },
  };
}

export type PlanService = ReturnType<typeof createPlanService>;

export function startRecurringPlanScheduler(job: Pick<PlanService, 'runDue'>) {
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running) return;
    running = job
      .runDue()
      .then(({ failed }) => {
        if (failed > 0) console.warn(`[bafang-core] recurring plans deferred: ${failed}`);
      })
      .catch(() => console.warn('[bafang-core] recurring plan tick failed'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, 60_000);
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
