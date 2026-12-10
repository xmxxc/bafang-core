import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { parseSettlementRunMinutes } from '../../src/config';
import { createDb } from '../../src/db';
import { UpstreamError } from '../../src/market/upstream';
import type { EmailLoginResponse } from '../../src/routes/auth';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';
import { eastmoneySamples, RecordedUpstream, type Replay } from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

const fundCode = '110020';

const zeroGainFund = '900101';
const estimatedFund = '900102';
const unavailableFund = '900103';
const closedFund = '900104';

function syntheticMarket(
  navs: (code: string, startDate: string | null) => readonly [string, string][] | UpstreamError,
): Replay {
  return (url) => {
    if (url.hostname === 'fundmobapi.eastmoney.com') {
      const code = url.searchParams.get('FCODE');
      return JSON.stringify({
        ErrCode: 0,
        Datas:
          code === '900199'
            ? null
            : {
                FCODE: code,
                SHORTNAME: `Test fund ${code}`,
                FTYPE: code === unavailableFund ? 'QDII' : '债券型',
                SSBCFMDATA: code === closedFund ? 0 : 1,
              },
      });
    }
    if (url.hostname === 'api.fund.eastmoney.com') {
      const startDate = url.searchParams.get('startDate');
      const points = navs(url.searchParams.get('fundCode')!, startDate);
      if (points instanceof UpstreamError) return points;
      return JSON.stringify({
        ErrCode: 0,
        Data: {
          LSJZList: points
            .filter(([date]) => date >= (startDate ?? ''))
            .slice(0, Number(url.searchParams.get('pageSize')))
            .map(([date, value]) => ({ FSRQ: date, DWJZ: value })),
        },
      });
    }
    if (url.hostname === 'fundcomapi.tiantianfunds.com') {
      return JSON.stringify({
        success: true,
        data: [
          {
            FCODE: estimatedFund,
            GSZ: '2.0200',
            GSZZL: 1,
            NAV: '2.0000',
            PDATE: '2026-11-05',
            GZTIME: '2026-11-06 10:00',
          },
        ],
      });
    }
    if (url.hostname === 'hq.sinajs.cn') return 'no test estimate';
    return new UpstreamError('bad_response', 'no synthetic market response');
  };
}

describe('MCP ledger tools', () => {
  let schema: TestSchema | undefined;
  let app: App;
  let verificationCode: string;
  let accountNumber: number;
  let now: Date;
  let upstream: RecordedUpstream;

  beforeEach(async () => {
    schema = await createTestSchema();
    accountNumber = 0;
    now = new Date('2026-11-06T00:00:00Z');
    upstream = new RecordedUpstream(eastmoneySamples);
    app = createApp({
      accessTokenEncryptionKey: testAccessTokenEncryptionKey,
      database: createDb(schema.pool),
      clock: { now: () => now },
      tradingCalendar: new ChineseTradingCalendar(['2026-11-09'], [2026]),
      settlementRunMinutes: parseSettlementRunMinutes('22:10,21:45'),
      upstream,
      mailer: {
        async sendVerificationCode(_email, code) {
          verificationCode = code;
        },
      },
      wechat: { openid: async (code) => code },
    });
  });

  afterEach(async () => {
    if (schema) await dropTestSchema(schema);
    schema = undefined;
  });

  function post(path: string, body: object, cookie?: string) {
    return app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });
  }

  async function issue(cookie: string, name: string, scope: 'read' | 'write') {
    const issued = await post('/v1/me/access-tokens', { name, scope }, cookie);
    expect(issued.status).toBe(201);
    return (await issued.json()) as { token: string; item: { id: string } };
  }

  async function account(name: string) {
    const email = `mcp-${++accountNumber}@example.test`;
    expect((await post('/v1/auth/email/request', { email })).status).toBe(200);
    const login = await post('/v1/auth/email/login', {
      email,
      code: verificationCode,
      device: 'web',
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('Set-Cookie')!.split(';')[0]!;
    const { user } = (await login.json()) as EmailLoginResponse;
    const access = await issue(cookie, name, 'write');
    const list = await app.request('/v1/channels', { headers: { Cookie: cookie } });
    expect(list.status).toBe(200);
    const { items } = (await list.json()) as { items: { id: string }[] };
    return { cookie, userId: user.id, channelId: items[0]!.id, ...access };
  }

  function call(token: string, name: string, args: object, cookie?: string) {
    return app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
  }

  async function result(token: string, name: string, args: object) {
    const response = await call(token, name, args);
    expect(response.status).toBe(200);
    const reply = (await response.json()) as {
      result?: { structuredContent: Record<string, unknown>; isError?: boolean };
    };
    expect(reply.result).toBeDefined();
    return reply.result!;
  }

  async function position(owner: { token: string; channelId: string }) {
    const created = await result(owner.token, 'position_create', {
      requestId: 'create-position',
      channelId: owner.channelId,
      fundCode,
      shares: '100',
      totalCost: '150',
    });
    expect(created.structuredContent).toMatchObject({ fundCode, shares: '100.0000' });
    return created.structuredContent.id as string;
  }

  it('uses the authenticating token for trade provenance and commits a concurrent retry only once', async () => {
    const owner = await account('Ledger BOT');
    const positionId = await position(owner);
    const argumentsA = {
      requestId: 'one-purchase',
      positionId,
      trade: { type: 'buy', amount: '5.00', feeRate: '0' },
    };
    const attempts = await Promise.all(
      Array.from({ length: 6 }, () => result(owner.token, 'trade_record', argumentsA)),
    );
    expect(
      attempts.every((entry) => entry.structuredContent.id === attempts[0]?.structuredContent.id),
    ).toBe(true);
    const tradeId = attempts[0]!.structuredContent.id;
    expect(attempts[0]!.structuredContent).toMatchObject({
      amount: '5.00',
      provenance: { kind: 'mcp', id: owner.item.id, name: 'Ledger BOT' },
    });
    const reordered = await result(owner.token, 'trade_record', {
      trade: { feeRate: '0', amount: '5.00', type: 'buy' },
      positionId,
      requestId: 'one-purchase',
    });
    expect(reordered).toEqual(attempts[0]);

    const conflict = await result(owner.token, 'trade_record', {
      ...argumentsA,
      trade: { type: 'buy', amount: '6.00', feeRate: '0' },
    });
    expect(conflict).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'request_id_conflict' } },
    });
    const operationConflict = await result(owner.token, 'watchlist_add', {
      code: fundCode,
      requestId: 'one-purchase',
    });
    expect(operationConflict.structuredContent).toMatchObject({
      error: { code: 'request_id_conflict' },
    });
    const listing = await result(owner.token, 'trades_list', { positionId });
    expect(listing.structuredContent).toMatchObject({ items: [{ id: tradeId }] });
    expect(listing.structuredContent.items).toHaveLength(1);

    const cancel = { requestId: 'cancel-record', positionId, tradeId };
    expect((await result(owner.token, 'trade_cancel', cancel)).structuredContent).toEqual({
      cancelled: true,
    });
    expect((await result(owner.token, 'trade_cancel', cancel)).structuredContent).toEqual({
      cancelled: true,
    });
  });

  it('rolls back the domain mutation and key when persistence of the replay result fails', async () => {
    const owner = await account('Rollback check');
    await schema!.pool.query(
      "ALTER TABLE mcp_write_requests ADD CONSTRAINT simulate_mcp_error CHECK (request_id <> 'retry-key' OR result IS NULL)",
    );
    const args = { requestId: 'retry-key', code: fundCode };
    expect((await result(owner.token, 'watchlist_add', args)).isError).toBe(true);
    expect((await result(owner.token, 'watchlist_list', {})).structuredContent.items).toHaveLength(
      0,
    );
    await schema!.pool.query('ALTER TABLE mcp_write_requests DROP CONSTRAINT simulate_mcp_error');
    expect((await result(owner.token, 'watchlist_add', args)).structuredContent).toEqual({
      code: fundCode,
      onWatchlist: true,
    });
  });

  it('isolates account IDs and retry keys, and checks token scope and revocation every request', async () => {
    const owner = await account('Owner');
    const stranger = await account('Stranger');
    const reader = await issue(owner.cookie, 'Read only', 'read');
    const miniLogin = await post('/v1/auth/wechat/login', { code: 'mcp-mini' });
    expect(miniLogin.status).toBe(200);
    const mini = (await miniLogin.json()) as { token: string };
    expect((await call(mini.token, 'channels_list', {})).status).toBe(401);
    expect((await call('', 'channels_list', {}, owner.cookie)).status).toBe(401);
    const positionId = await position(owner);
    const otherRead = await result(stranger.token, 'position_detail', { positionId });
    expect(otherRead).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'not_found' } },
    });
    const otherWrite = await result(stranger.token, 'position_calibrate', {
      positionId,
      requestId: 'foreign-position',
      shares: '55',
      totalCost: '50',
    });
    expect(otherWrite.structuredContent).toMatchObject({ error: { code: 'not_found' } });
    const accountSpoof = await call(stranger.token, 'position_detail', {
      positionId,
      userId: owner.userId,
    });
    expect(await accountSpoof.json()).toMatchObject({ error: { code: -32602 } });

    const args = { requestId: 'create-position', code: fundCode };
    const denied = await result(reader.token, 'watchlist_add', args);
    expect(denied.structuredContent).toMatchObject({ error: { code: 'write_scope_required' } });
    expect((await result(stranger.token, 'watchlist_add', args)).structuredContent).toEqual({
      code: fundCode,
      onWatchlist: true,
    });
    expect((await result(owner.token, 'watchlist_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });

    expect(
      (
        await app.request(`/v1/me/access-tokens/${stranger.item.id}`, {
          method: 'DELETE',
          headers: { Cookie: stranger.cookie },
        })
      ).status,
    ).toBe(204);
    expect((await call(stranger.token, 'watchlist_add', args)).status).toBe(401);
    expect((await post('/v1/me/deletion', { confirm: true }, owner.cookie)).status).toBe(202);
    expect((await call(owner.token, 'positions_list', {})).status).toBe(401);
  });

  it('creates, reads, pauses and removes a plan with owner isolation and replay', async () => {
    const owner = await account('Plan owner');
    const stranger = await account('Other account');
    const create = {
      requestId: 'create-plan',
      channelId: owner.channelId,
      fundCode,
      frequency: 'weekly',
      frequencyDay: 1,
      amount: '100.00',
    };
    const created = await result(owner.token, 'plan_create', create);
    expect(created.structuredContent).toMatchObject({ amount: '100.00', active: true });
    const id = created.structuredContent.id;
    expect((await result(owner.token, 'plan_create', create)).structuredContent).toEqual(
      created.structuredContent,
    );
    expect((await result(owner.token, 'plans_list', {})).structuredContent).toMatchObject({
      items: [{ id }],
      nextOffset: null,
    });
    expect((await result(stranger.token, 'plans_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });
    expect(
      (await result(stranger.token, 'plan_remove', { id, requestId: 'foreign-plan' }))
        .structuredContent,
    ).toMatchObject({ error: { code: 'not_found' } });
    expect(
      (await result(owner.token, 'plan_update', { id, active: false, requestId: 'pause-plan' }))
        .structuredContent,
    ).toMatchObject({ active: false, nextRunDate: null });
    const remove = { id, requestId: 'remove-plan' };
    expect((await result(owner.token, 'plan_remove', remove)).structuredContent).toEqual({
      removed: true,
    });
    expect((await result(owner.token, 'plan_remove', remove)).structuredContent).toEqual({
      removed: true,
    });
    expect((await result(owner.token, 'plans_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });
  });

  it('reports gain date, source and coverage for held shares and retains cleared history', async () => {
    now = new Date('2026-11-06T02:00:00Z');
    upstream.use(
      syntheticMarket((code) => {
        if (code === unavailableFund) return [];
        if (code === estimatedFund) return [['2026-11-05', '2.0000']];
        return [
          ['2026-11-06', '2.0000'],
          ['2026-11-05', '2.0000'],
        ];
      }),
    );
    const owner = await account('Synthetic gains');
    const { items: channels } = (await result(owner.token, 'channels_list', {}))
      .structuredContent as {
      items: { id: string }[];
    };
    const closedChannel = channels[1]!.id;
    const unavailableChannel = channels[2]!.id;
    const summary = async (args: object = {}) =>
      (await result(owner.token, 'positions_summary', args)).structuredContent;
    const open = (code: string, channelId = owner.channelId) =>
      result(owner.token, 'position_create', {
        requestId: `open-${code}`,
        channelId,
        fundCode: code,
        shares: '10',
        totalCost: '15',
      });

    expect(await summary()).toMatchObject({
      todayGain: '0.00',
      dailyGain: {
        amount: '0.00',
        date: null,
        status: 'none',
        completeness: 'not_applicable',
        expectedPositionCount: 0,
        includedPositionCount: 0,
      },
    });
    await open(unavailableFund, unavailableChannel);
    expect(await summary({ channelId: unavailableChannel })).toMatchObject({
      todayGain: null,
      dailyGain: {
        amount: null,
        date: null,
        status: 'unavailable',
        completeness: 'unavailable',
        expectedPositionCount: 1,
        includedPositionCount: 0,
      },
    });
    await open(zeroGainFund);
    expect(await summary({ channelId: owner.channelId })).toMatchObject({
      todayGainComplete: true,
      dailyGain: {
        amount: '0.00',
        date: '2026-11-06',
        status: 'confirmed',
        completeness: 'complete',
        expectedPositionCount: 1,
        includedPositionCount: 1,
        confirmedPositionCount: 1,
      },
    });
    await open(estimatedFund);
    const closed = await open(closedFund, closedChannel);
    const positionId = closed.structuredContent.id;
    await result(owner.token, 'trade_record', {
      requestId: 'close',
      positionId,
      trade: {
        type: 'sell',
        shares: '10',
        feeRate: '0',
        submittedDate: '2026-11-05',
        beforeCutoff: true,
      },
    });
    expect(await app.runSettlement()).toMatchObject({ confirmed: 1, failed: 0 });

    expect(await summary()).toMatchObject({
      timeZone: 'Asia/Shanghai',
      valuationNavDates: ['2026-11-05', '2026-11-06'],
      realizedGain: '5.00',
      todayGain: '0.20',
      todayGainStatus: 'mixed',
      todayGainComplete: false,
      dailyGain: {
        amount: '0.20',
        date: '2026-11-06',
        status: 'mixed',
        completeness: 'partial',
        expectedPositionCount: 3,
        includedPositionCount: 2,
        confirmedPositionCount: 1,
        estimatedPositionCount: 1,
      },
    });
    expect(await summary({ channelId: closedChannel })).toMatchObject({
      realizedGain: '5.00',
      dailyGain: {
        amount: '0.00',
        status: 'none',
        date: null,
        completeness: 'not_applicable',
        expectedPositionCount: 0,
        includedPositionCount: 0,
      },
    });
    await result(owner.token, 'trade_record', {
      requestId: 'reopen',
      positionId,
      trade: {
        type: 'buy',
        amount: '10',
        feeRate: '0',
        beforeCutoff: false,
      },
    });
    expect(await summary({ channelId: closedChannel })).toMatchObject({
      dailyGain: {
        completeness: 'not_applicable',
        expectedPositionCount: 0,
        includedPositionCount: 0,
      },
    });

    const market = await result(owner.token, 'fund_estimates', {
      codes: [estimatedFund, unavailableFund],
    });
    expect(market.structuredContent).toMatchObject({
      market: 'cn',
      timeZone: 'Asia/Shanghai',
      items: [
        {
          code: estimatedFund,
          status: 'estimated',
          estimate: { source: 'tiantian', referenceOnly: true },
        },
        { code: unavailableFund, status: 'unavailable', estimate: null },
      ],
    });
    const missing = await open('900199');
    expect(missing).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'fund_not_found' } },
    });
    expect(JSON.stringify(missing)).not.toContain('900199');
  });

  it.each([
    {
      scenario: 'empty latest with recent history',
      applicationDate: '2026-11-05',
      emptyLatest: true,
    },
    {
      scenario: 'a match only in one-year history',
      applicationDate: '2026-07-01',
      emptyLatest: false,
    },
  ])(
    'reports the exact NAV available to settlement for $scenario',
    async ({ applicationDate, emptyLatest }) => {
      now = new Date('2026-11-10T13:50:00Z');
      upstream.use(
        syntheticMarket((_code, startDate) =>
          emptyLatest && startDate === null
            ? []
            : [
                ['2026-11-10', '2.1000'],
                [applicationDate, '2.0000'],
              ],
        ),
      );
      const owner = await account('Historical NAV settlement');
      const positionId = await position(owner);
      const created = await result(owner.token, 'trade_record', {
        requestId: 'historical-buy',
        positionId,
        trade: {
          type: 'buy',
          amount: '10',
          feeRate: '0',
          submittedDate: applicationDate,
          beforeCutoff: true,
        },
      });
      expect(created.structuredContent).toMatchObject({ status: 'pending', applicationDate });

      const list = async () =>
        (await result(owner.token, 'trades_list', { positionId })).structuredContent;
      expect(await list()).toMatchObject({
        settlementSchedule: { rounds: ['21:45', '22:10'] },
        items: [
          {
            status: 'pending',
            settlement: {
              state: 'awaiting_confirmation',
              navDate: applicationDate,
              currentCheckpoint: '2026-11-10T21:45:00+08:00',
              nextCheckpoint: '2026-11-10T22:10:00+08:00',
            },
          },
        ],
      });

      expect(await app.runSettlement()).toMatchObject({ confirmed: 1, failed: 0 });
      expect(await list()).toMatchObject({
        items: [
          { status: 'confirmed', confirmedNav: '2.0000', settlement: { state: 'confirmed' } },
        ],
      });
    },
  );

  it('shows eligible checkpoints and NAV evidence, then the stored confirmation without changing a write replay', async () => {
    now = new Date('2026-11-05T02:00:00Z');
    let navState = 'late';
    upstream.use(
      syntheticMarket(() => {
        if (navState === 'error') return new UpstreamError('timeout', 'synthetic-private-upstream');
        if (navState === 'published')
          return [
            ['2026-11-06', '2.1000'],
            ['2026-11-05', '2.0000'],
          ];
        return [['2026-11-04', '2.0000']];
      }),
    );
    const owner = await account('Synthetic settlement');
    const opened = await result(owner.token, 'position_create', {
      requestId: 'open',
      channelId: owner.channelId,
      fundCode: zeroGainFund,
      shares: '10',
      totalCost: '15',
    });
    const positionId = opened.structuredContent.id;
    const record = {
      requestId: 'buy',
      positionId,
      trade: { type: 'buy', amount: '10', feeRate: '0' },
    };
    const created = await result(owner.token, 'trade_record', record);
    const id = created.structuredContent.id;
    const list = async () =>
      (await result(owner.token, 'trades_list', { positionId, limit: 1 })).structuredContent;
    expect(await list()).toMatchObject({
      settlementSchedule: { timeZone: 'Asia/Shanghai', rounds: ['21:45', '22:10'] },
      nextOffset: null,
      items: [
        {
          id,
          status: 'pending',
          applicationDate: '2026-11-05',
          settlementDate: '2026-11-06',
          settlement: {
            state: 'waiting_settlement_date',
            navDate: '2026-11-05',
            currentCheckpoint: null,
            nextCheckpoint: '2026-11-06T21:45:00+08:00',
          },
        },
      ],
    });
    now = new Date('2026-11-06T13:40:00Z');
    navState = 'error';
    const unknown = await list();
    expect(unknown).toMatchObject({
      items: [{ status: 'pending', settlement: { state: 'unknown', currentCheckpoint: null } }],
    });
    expect(JSON.stringify(unknown)).not.toContain('synthetic-private-upstream');
    now = new Date('2026-11-06T13:45:00Z');
    navState = 'late';
    expect(await list()).toMatchObject({
      items: [
        {
          status: 'pending',
          settlement: {
            state: 'waiting_nav',
            currentCheckpoint: '2026-11-06T21:45:00+08:00',
            nextCheckpoint: '2026-11-06T22:10:00+08:00',
          },
        },
      ],
    });
    now = new Date('2026-11-06T14:11:00Z');
    navState = 'published';
    expect(await list()).toMatchObject({
      items: [
        {
          status: 'pending',
          settlement: {
            state: 'awaiting_confirmation',
            currentCheckpoint: '2026-11-06T22:10:00+08:00',
            nextCheckpoint: '2026-11-10T21:45:00+08:00',
          },
        },
      ],
    });
    now = new Date('2026-11-06T16:15:00Z');
    expect(await list()).toMatchObject({
      items: [
        {
          status: 'pending',
          settlement: {
            state: 'awaiting_confirmation',
            currentCheckpoint: null,
            nextCheckpoint: '2026-11-10T21:45:00+08:00',
          },
        },
      ],
    });
    now = new Date('2026-11-10T13:45:00Z');
    expect(await app.runSettlement()).toMatchObject({ confirmed: 1, failed: 0 });
    expect(await list()).toMatchObject({
      items: [
        {
          id,
          status: 'confirmed',
          confirmedNav: '2.0000',
          confirmedShares: '5.0000',
          settlement: { state: 'confirmed', currentCheckpoint: null, nextCheckpoint: null },
        },
      ],
    });
    expect(await result(owner.token, 'trade_record', record)).toEqual(created);

    const transfer = await result(owner.token, 'switch_create', {
      requestId: 'switch',
      positionId,
      targetChannelId: owner.channelId,
      targetFundCode: estimatedFund,
      shares: '2',
      outFeeRate: '0',
      inFeeRate: '0',
      submittedDate: '2026-11-05',
      beforeCutoff: true,
    });
    const { structuredContent: switchDetail } = await result(owner.token, 'switch_detail', {
      switchId: transfer.structuredContent.id,
    });
    expect(switchDetail).toMatchObject({
      items: [
        { type: 'switch_out', status: 'pending', settlement: { state: 'awaiting_confirmation' } },
        {
          type: 'switch_in',
          status: 'pending',
          positionId: null,
          amount: null,
          settlement: { state: 'waiting_switch_proceeds' },
        },
      ],
    });
  });
});
