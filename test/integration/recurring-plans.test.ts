import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import { UpstreamError } from '../../src/market/upstream';
import type { Plan } from '../../src/platform/plans';
import type { WeChatLoginResponse } from '../../src/routes/auth';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { eastmoneySamples, RecordedUpstream, type Replay } from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

describe('定投计划', () => {
  let db: TestSchema;
  let now: Date;

  beforeEach(async () => {
    db = await createTestSchema();
    now = new Date('2026-11-06T16:00:00Z'); // 上海周六
  });

  afterEach(async () => {
    if (db) await dropTestSchema(db);
  });

  function makeApp(holidays: string[] = [], replay: Replay = eastmoneySamples) {
    return createApp({
      database: createDb(db.pool),
      upstream: new RecordedUpstream(replay),
      clock: { now: () => now },
      tradingCalendar: new ChineseTradingCalendar(holidays, [2026, 2027]),
      wechat: { openid: async (code) => code },
    });
  }

  async function login(app: App) {
    const response = await app.request('/v1/auth/wechat/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: randomUUID() }),
    });
    expect(response.status).toBe(200);
    const { token } = (await response.json()) as WeChatLoginResponse;
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const { items } = (await (await app.request('/v1/channels', { headers })).json()) as {
      items: { id: string }[];
    };
    return { headers, channelId: items[0]!.id };
  }

  const route = '/v1/recurring-plans';
  const terms = { fundCode: '110020', amount: '10.01', frequency: 'daily' };

  function submit(
    app: App,
    headers: Record<string, string>,
    method: string,
    path: string,
    body?: unknown,
  ) {
    return app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function createPlan(app: App, owner: Awaited<ReturnType<typeof login>>, extra = {}) {
    const response = await submit(app, owner.headers, 'POST', route, {
      ...terms,
      channelId: owner.channelId,
      ...extra,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as Plan;
  }

  async function updatePlan(
    app: App,
    owner: Awaited<ReturnType<typeof login>>,
    id: string,
    patch: unknown,
  ) {
    const response = await submit(app, owner.headers, 'PUT', `${route}/${id}`, patch);
    expect(response.status).toBe(200);
    return (await response.json()) as Plan;
  }

  async function positions(app: App, headers: Record<string, string>) {
    const response = await app.request('/v1/positions?includeCleared=true', { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: { id: string }[] }).items;
  }

  async function history(app: App, headers: Record<string, string>, position: string) {
    const response = await app.request(`/v1/positions/${position}/trades`, { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as { items: unknown[] }).items;
  }

  it('creates and lists plans within the authenticated owner and channel', async () => {
    const app = makeApp();
    const owner = await login(app);
    const stranger = await login(app);
    const terms = {
      channelId: owner.channelId,
      fundCode: '110020',
      amount: '10.01',
      frequency: 'daily',
    };

    expect((await app.request(route)).status).toBe(401);
    const response = await app.request(route, {
      method: 'POST',
      headers: owner.headers,
      body: JSON.stringify(terms),
    });
    expect(response.status).toBe(201);
    const plan = (await response.json()) as Plan;
    expect(plan).toMatchObject({
      ...terms,
      active: true,
      frequencyDay: null,
      startDate: '2026-11-07',
      feeRate: '0.000000',
      nextRunDate: '2026-11-09',
    });
    expect(await (await app.request(route, { headers: owner.headers })).json()).toEqual({
      items: [plan],
    });
    expect(await (await app.request(route, { headers: stranger.headers })).json()).toEqual({
      items: [],
    });
    expect(
      (
        await app.request(route, {
          method: 'POST',
          headers: stranger.headers,
          body: JSON.stringify(terms),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`${route}/${plan.id}`, {
          method: 'PUT',
          headers: stranger.headers,
          body: JSON.stringify({ active: false }),
        })
      ).status,
    ).toBe(404);
    expect(
      (await app.request(`${route}/${plan.id}`, { method: 'DELETE', headers: stranger.headers }))
        .status,
    ).toBe(404);
  });

  it('rejects invalid schedules, decimals, dates and owner overrides', async () => {
    const app = makeApp();
    const owner = await login(app);
    for (const invalid of [
      { amount: '0.00' },
      { amount: '1.005' },
      { feeRate: '1.000001' },
      { startDate: '2026-02-29' },
      { frequencyDay: 1 },
      { frequency: 'weekly' },
      { frequency: 'weekly', frequencyDay: 0 },
      { frequency: 'weekly', frequencyDay: 8 },
      { frequency: 'monthly', frequencyDay: 32 },
      { userId: randomUUID() },
    ]) {
      const response = await submit(app, owner.headers, 'POST', route, {
        ...terms,
        channelId: owner.channelId,
        ...invalid,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'validation_error' } });
    }
    const weekly = await createPlan(app, owner, { frequency: 'weekly', frequencyDay: 7 });
    expect(weekly.nextRunDate).toBe('2026-11-09');
    expect(
      (await submit(app, owner.headers, 'PUT', `${route}/${weekly.id}`, { frequencyDay: 8 }))
        .status,
    ).toBe(400);
    const daily = await updatePlan(app, owner, weekly.id, { frequency: 'daily' });
    expect(daily).toMatchObject({ frequency: 'daily', frequencyDay: null });
  });

  it('runs only eligible daily periods after creation, edits, pauses and resumes', async () => {
    const app = makeApp();
    const owner = await login(app);
    const plan = await createPlan(app, owner, { startDate: '2026-10-01', feeRate: '0.0015' });
    expect(plan.nextRunDate).toBe('2026-11-09');
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });

    now = new Date('2026-11-09T00:00:00Z');
    const secondApp = makeApp();
    const outcomes = await Promise.all([
      app.recurringPlans!.runDue(),
      secondApp.recurringPlans!.runDue(),
    ]);
    expect(outcomes.map(({ generated }) => generated).sort()).toEqual([0, 1]);
    const [firstPosition] = await positions(app, owner.headers);
    expect(firstPosition).toMatchObject({
      fundCode: terms.fundCode,
      channelId: owner.channelId,
      shares: '0.0000',
      totalCost: '0.00',
      pendingAmount: '10.01',
    });
    expect(await history(app, owner.headers, firstPosition!.id)).toMatchObject([
      {
        type: 'buy',
        status: 'pending',
        amount: '10.01',
        feeRate: '0.001500',
        applicationDate: '2026-11-09',
        provenance: { kind: 'recurring', id: plan.id, name: expect.stringContaining('定投计划') },
      },
    ]);

    now = new Date('2026-11-11T00:00:00Z');
    expect(await updatePlan(app, owner, plan.id, { amount: '20.02' })).toMatchObject({
      nextRunDate: '2026-11-11',
    });
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 1, failed: 0 });
    expect(await updatePlan(app, owner, plan.id, { amount: '30.03' })).toMatchObject({
      nextRunDate: '2026-11-12',
    });
    const paused = await updatePlan(app, owner, plan.id, { active: false });
    expect(paused).toMatchObject({ active: false, nextRunDate: null });
    now = new Date('2026-11-16T00:00:00Z');
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });
    const resumed = await updatePlan(app, owner, plan.id, { active: true });
    expect(resumed).toMatchObject({ active: true, nextRunDate: '2026-11-16' });
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 1, failed: 0 });
    expect((await submit(app, owner.headers, 'DELETE', `${route}/${plan.id}`)).status).toBe(204);
    now = new Date('2026-11-18T00:00:00Z');
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });
    expect(await history(app, owner.headers, firstPosition!.id)).toMatchObject([
      { applicationDate: '2026-11-09', amount: '10.01' },
      { applicationDate: '2026-11-11', amount: '20.02' },
      { applicationDate: '2026-11-16', amount: '30.03', provenance: { id: plan.id } },
    ]);
  });

  it('keeps distinct ISO weeks when an extended closure rolls them onto the same day', async () => {
    const holidays = [
      '2026-11-09',
      '2026-11-10',
      '2026-11-11',
      '2026-11-12',
      '2026-11-13',
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
    ];
    const app = makeApp(holidays);
    const owner = await login(app);
    const plan = await createPlan(app, owner, { frequency: 'weekly', frequencyDay: 1 });
    expect(plan.nextRunDate).toBe('2026-11-23');
    now = new Date('2026-11-20T00:00:00Z');
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });
    now = new Date('2026-11-23T00:00:00Z');
    for (let n = 0; n < 3; n++) {
      expect(await app.recurringPlans!.runDue()).toEqual({ generated: 1, failed: 0 });
    }
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });
    const [position] = await positions(app, owner.headers);
    expect(await history(app, owner.headers, position!.id)).toMatchObject(
      Array.from({ length: 3 }, () => ({
        applicationDate: '2026-11-23',
        provenance: { kind: 'recurring', id: plan.id },
      })),
    );
  });

  it('clamps month-end runs and recovers from upstream and transaction failure', async () => {
    let upstreamAvailable = true;
    const app = makeApp([], (url) =>
      upstreamAvailable ? eastmoneySamples(url) : new UpstreamError('network', 'test failure'),
    );
    now = new Date('2027-02-27T00:00:00Z');
    const owner = await login(app);
    const plan = await createPlan(app, owner, { frequency: 'monthly', frequencyDay: 31 });
    expect(plan.nextRunDate).toBe('2027-03-01'); // 2 月 28 日为周日
    now = new Date('2027-03-03T00:00:00Z');
    upstreamAvailable = false;
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 1 });
    expect(await positions(app, owner.headers)).toEqual([]);
    upstreamAvailable = true;
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 0 });

    now = new Date('2027-03-03T00:05:00Z');
    await db.pool.query(
      'ALTER TABLE trades ADD CONSTRAINT synthetic_failure CHECK (amount <> 10.01)',
    );
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 0, failed: 1 });
    expect(await positions(app, owner.headers)).toEqual([]);
    await db.pool.query('ALTER TABLE trades DROP CONSTRAINT synthetic_failure');

    now = new Date('2027-03-03T00:10:00Z');
    expect(await app.recurringPlans!.runDue()).toEqual({ generated: 1, failed: 0 });
    const [position] = await positions(app, owner.headers);
    expect(await history(app, owner.headers, position!.id)).toMatchObject([
      { applicationDate: '2027-03-01', amount: '10.01' },
    ]);
    const response = await app.request(route, { headers: owner.headers });
    expect(await response.json()).toMatchObject({ items: [{ nextRunDate: '2027-03-31' }] });
  });
});
