import { EventEmitter } from 'node:events';
import { Pool, type PoolClient } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createDb } from '../../src/db';
import { nominalDate, occurrence, tradingDate } from '../../src/platform/plan-calendar';
import { createPlanSchema, updatePlanSchema } from '../../src/platform/plan-schema';
import { createPlanService, startRecurringPlanScheduler } from '../../src/platform/plans';
import { ChineseTradingCalendar } from '../../src/trading-calendar';

describe('定投日历', () => {
  it('uses trading dates for daily periods and ISO weeks for weekly periods', () => {
    const calendar = new ChineseTradingCalendar(['2026-11-09', '2026-11-10'], [2026]);
    expect(tradingDate('2026-11-08', calendar, -1)).toBe('2026-11-06');
    expect(occurrence('2026-11-08', { frequency: 'daily', frequencyDay: null }, calendar)).toEqual({
      runDate: '2026-11-11',
      periodKey: 'daily:2026-11-11',
      nextCursor: '2026-11-12',
    });
    const mondays = { frequency: 'weekly', frequencyDay: 1 } as const;
    expect(nominalDate('2026-11-07', mondays)).toBe('2026-11-09');
    expect(occurrence('2026-11-09', mondays, calendar)).toEqual({
      runDate: '2026-11-11',
      periodKey: 'weekly:2026-11-09',
      nextCursor: '2026-11-16',
    });
  });

  it('waits for complete coverage before assuming a weekday is an execution day', () => {
    const calendar = new ChineseTradingCalendar(['2026-12-31'], [2026]);
    expect(tradingDate('2026-12-31', calendar)).toBeNull();
    expect(tradingDate('2027-01-04', calendar)).toBeNull();
  });

  it('clamps to actual month end and rolls the execution date without changing the period', () => {
    const calendar = new ChineseTradingCalendar([], [2026, 2027]);
    const monthEnd = { frequency: 'monthly', frequencyDay: 31 } as const;
    expect(nominalDate('2027-02-01', monthEnd)).toBe('2027-02-28');
    expect(occurrence('2027-02-28', monthEnd, calendar)).toEqual({
      runDate: '2027-03-01',
      periodKey: 'monthly:2027-02',
      nextCursor: '2027-03-31',
    });
    expect(nominalDate('2028-02-01', monthEnd)).toBe('2028-02-29');
    expect(nominalDate('2028-04-30', monthEnd)).toBe('2028-04-30');
  });
});

describe('定投契约', () => {
  const daily = {
    channelId: '2f3a39e2-a931-4af9-a189-77d8038d5d79',
    fundCode: '110020',
    frequency: 'daily',
    amount: '100.01',
  };

  it('requires valid decimal terms and calendar days while allowing partial edits', () => {
    expect(createPlanSchema.safeParse(daily).success).toBe(true);
    expect(createPlanSchema.safeParse({ ...daily, amount: '0.00' }).success).toBe(false);
    expect(createPlanSchema.safeParse({ ...daily, feeRate: '0.1234567' }).success).toBe(false);
    expect(createPlanSchema.safeParse({ ...daily, startDate: '2026-02-29' }).success).toBe(false);
    expect(createPlanSchema.safeParse({ ...daily, active: 'true' }).success).toBe(false);
    expect(createPlanSchema.safeParse({ ...daily, frequencyDay: 1 }).success).toBe(false);
    expect(
      createPlanSchema.safeParse({ ...daily, frequency: 'weekly', frequencyDay: 7 }).success,
    ).toBe(true);
    expect(
      createPlanSchema.safeParse({ ...daily, frequency: 'weekly', frequencyDay: 8 }).success,
    ).toBe(false);
    expect(updatePlanSchema.parse({ active: false })).toEqual({ active: false });
    expect(updatePlanSchema.safeParse({ userId: daily.channelId }).success).toBe(false);
  });

  it('registers the authenticated routes and both Plan response forms in OpenAPI', async () => {
    const app = createApp();
    const response = await app.request('/v1/openapi');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      paths: {
        '/v1/recurring-plans': {
          get: {
            security: [{ SessionCookie: [] }, { SessionBearer: [] }],
            responses: { '200': { description: '计划列表' } },
          },
          post: { responses: { '201': { description: '已创建' } } },
        },
        '/v1/recurring-plans/{id}': {
          put: { responses: { '200': { description: '已更新' } } },
          delete: { responses: { '204': { description: '已删除' } } },
        },
      },
    });
    expect((await app.request('/v1/recurring-plans')).status).toBe(503);
  });
});

describe('定投调度', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('recovers after a failed tick, prevents overlapping work and stops admission before draining', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let complete: (result: { generated: number; failed: number }) => void = () => undefined;
    const inFlight = new Promise<{ generated: number; failed: number }>((resolve) => {
      complete = resolve;
    });
    const runDue = vi
      .fn()
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockReturnValueOnce(inFlight);
    const stop = startRecurringPlanScheduler({ runDue });
    expect(runDue).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(runDue).toHaveBeenCalledTimes(2);
    const drained = vi.fn();
    const stopping = stop().then(drained);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drained).not.toHaveBeenCalled();
    expect(runDue).toHaveBeenCalledTimes(2);
    complete({ generated: 1, failed: 0 });
    await stopping;
    expect(drained).toHaveBeenCalledTimes(1);
  });

  it('discards a leased connection if PostgreSQL stops responding to the due-plan query', async () => {
    vi.useFakeTimers();
    let disconnect = () => {};
    const query = vi.fn(
      () =>
        new Promise((_, reject) => {
          disconnect = () => reject(new Error('connection terminated'));
        }),
    );
    const release = vi.fn(() => disconnect());
    const client = Object.assign(new EventEmitter(), { query, release }) as unknown as PoolClient;
    const pool = new Pool();
    vi.spyOn(pool, 'connect').mockImplementation((async () => client) as typeof pool.connect);
    const service = createPlanService({
      db: createDb(pool),
      clock: { now: () => new Date('2026-11-06T00:00:00Z') },
      calendar: new ChineseTradingCalendar([], [2026, 2027]),
      funds: { get: vi.fn() },
      trades: { create: vi.fn() },
    });
    const expired = expect(service.runDue()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20_000);
    await expired;
    expect(query).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
    await pool.end();
  });
});
