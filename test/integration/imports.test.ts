import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import type { ImportEnvelope, ImportReport } from '../../src/platform/import-schema';
import { estimateSamples, quoteSamples, RecordedUpstream } from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

function envelope(
  batchId: string,
  records: Partial<ImportEnvelope['records']> = {},
): ImportEnvelope {
  return {
    version: 1,
    sourceId: 'indexeddb-local',
    batchId,
    records: {
      channels: [],
      positions: [],
      trades: [],
      watchlist: [],
      recurringPlans: [],
      ...records,
    },
  };
}

describe('Studio imports', () => {
  let db: TestSchema | undefined;
  let app: App;
  let verificationCode: string;

  beforeEach(async () => {
    db = await createTestSchema();
    const fundSamples = estimateSamples();
    app = createApp({
      database: createDb(db.pool),
      clock: { now: () => new Date('2026-11-06T10:00:00Z') },
      tradingCalendar: new ChineseTradingCalendar([], [2026]),
      upstream: new RecordedUpstream((url) =>
        url.hostname === 'qt.gtimg.cn' || url.hostname === 'd.10jqka.com.cn'
          ? quoteSamples(url)
          : fundSamples(url),
      ),
      mailer: {
        async sendVerificationCode(_email, code) {
          verificationCode = code;
        },
      },
      wechat: {
        async openid(code) {
          return code;
        },
      },
    });
  });

  afterEach(async () => {
    if (db) await dropTestSchema(db);
  });

  function api(path: string, cookie?: string, body?: unknown, headers?: Record<string, string>) {
    return app.request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function webLogin(email: string) {
    expect((await api('/v1/auth/email/request', undefined, { email })).status).toBe(200);
    const res = await api('/v1/auth/email/login', undefined, {
      email,
      code: verificationCode,
      device: 'web',
    });
    expect(res.ok).toBe(true);
    const cookie = res.headers.get('set-cookie')!.split(';')[0]!;
    return cookie;
  }

  async function preview(cookie: string, input: ImportEnvelope) {
    const response = await api('/v1/me/imports/preview', cookie, input);
    expect(response.status).toBe(200);
    return (await response.json()) as ImportReport;
  }

  function commit(cookie: string, input: ImportEnvelope, digest: string) {
    return api('/v1/me/imports/commit', cookie, { ...input, digest });
  }

  it('imports factual snapshots and history once, even for concurrent and cross-batch retries', async () => {
    const cookie = await webLogin('snapshot@example.test');
    const input = envelope('initial', {
      channels: [{ externalId: 'c1', name: '导入银行' }],
      positions: [
        {
          externalId: 'p1',
          channelExternalId: 'c1',
          fundCode: '110020',
          shares: '100.0000',
          totalCost: '84.21',
          snapshotDate: '2026-11-06',
          realizedGain: '-3.42',
          realizedGainCost: '10.00',
        },
      ],
      trades: [
        {
          externalId: 't1',
          positionExternalId: 'p1',
          kind: 'sell',
          status: 'confirmed',
          submittedDate: '2026-11-03',
          beforeCutoff: true,
          applicationDate: '2026-11-03',
          settlementDate: '2026-11-04',
          shares: '5',
          amount: '6.58',
          feeRate: '0',
          confirmedNav: '1.316',
          confirmedShares: '5',
          includedInSnapshot: true,
        },
        {
          externalId: 't2',
          positionExternalId: 'p1',
          kind: 'buy',
          status: 'pending',
          submittedDate: '2026-11-05',
          beforeCutoff: true,
          applicationDate: '2026-11-05',
          settlementDate: '2026-11-06',
          amount: '50',
          feeRate: '0',
        },
        { externalId: 't3', positionExternalId: 'p1', kind: 'transferOut', status: 'confirmed' },
      ],
      watchlist: [
        {
          externalId: 'w1',
          kind: 'fund',
          code: '110020',
          anchorPrice: '1.2345',
          anchorDate: '2026-11-03',
        },
        {
          externalId: 'w2',
          kind: 'index',
          code: '000001.SH',
          anchorPrice: '3500.23',
          anchorDate: '2026-11-03',
        },
      ],
      recurringPlans: [
        {
          externalId: 'r1',
          channelExternalId: 'c1',
          fundCode: '110020',
          amount: '80',
          frequency: 'weekly',
          frequencyDay: 2,
          active: false,
          startDate: '2026-11-05',
          feeRate: '0',
        },
      ],
    });
    const review = await preview(cookie, input);
    expect(review).toMatchObject({
      status: 'previewed',
      conflicts: [],
      unsupported: [{ externalId: 't3', code: 'switch_history_unsupported' }],
    });
    expect(review.accepted).toHaveLength(7);
    expect(await (await api('/v1/watchlist-items', cookie)).json()).toEqual({ items: [] });

    const changed = structuredClone(input);
    const channel = changed.records.channels[0]!;
    if ('name' in channel) channel.name = '改过的名字';
    expect((await commit(cookie, changed, review.digest)).status).toBe(409);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => commit(cookie, input, review.digest)),
    );
    expect(results.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    const [receipt, ...retries] = await Promise.all(
      results.map(async (result) => (await result.json()) as ImportReport),
    );
    expect(retries).toEqual([receipt, receipt, receipt]);
    expect(receipt).toMatchObject({ status: 'committed', digest: review.digest });
    expect(await (await api('/v1/me/imports/initial', cookie)).json()).toEqual(receipt);

    const positionId = receipt!.accepted.find((item) => item.kind === 'positions')!.targetId!;
    expect(await (await api(`/v1/positions/${positionId}`, cookie)).json()).toMatchObject({
      shares: '100.0000',
      totalCost: '84.21',
      realizedGain: '-3.42',
      realizedGainCost: '10.00',
      pendingAmount: '50.00',
    });
    expect(await (await api(`/v1/positions/${positionId}/trades`, cookie)).json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          status: 'confirmed',
          amount: '6.58',
          confirmedNav: '1.3160',
          confirmedShares: '5.0000',
        }),
        expect.objectContaining({ status: 'pending', amount: '50.00' }),
      ]),
    });
    expect(await (await api('/v1/watchlist-items', cookie)).json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ kind: 'fund', anchorPrice: '1.2345', anchorAt: '2026-11-03' }),
        expect.objectContaining({ kind: 'index', anchorPrice: '3500.23', anchorAt: '2026-11-03' }),
      ]),
    });
    expect(await (await api('/v1/recurring-plans', cookie)).json()).toMatchObject({
      items: [expect.objectContaining({ amount: '80.00', nextRunDate: null, active: false })],
    });
    const again = await preview(cookie, { ...input, batchId: 'second' });
    expect(again.accepted.map((item) => item.action)).toEqual(Array(7).fill('alreadyImported'));
    expect(again.unsupported).toEqual(review.unsupported);
    expect((await commit(cookie, { ...input, batchId: 'second' }, again.digest)).status).toBe(200);
    const dependent = envelope('third', {
      positions: [
        {
          externalId: 'p2',
          channelExternalId: 'c1',
          fundCode: '000001',
          shares: '10',
          totalCost: '12',
          snapshotDate: '2026-11-06',
        },
      ],
    });
    const dependentReview = await preview(cookie, dependent);
    expect(dependentReview.accepted).toEqual([
      { kind: 'positions', externalId: 'p2', action: 'create' },
    ]);

    const history = envelope('later-history', {
      positions: input.records.positions,
      trades: [
        {
          externalId: 'later-buy',
          positionExternalId: 'p1',
          kind: 'buy',
          status: 'confirmed',
          submittedDate: '2026-11-02',
          beforeCutoff: true,
          applicationDate: '2026-11-02',
          settlementDate: '2026-11-03',
          amount: '20',
          feeRate: '0',
          confirmedNav: '1.25',
          confirmedShares: '16',
          includedInSnapshot: true,
        },
        {
          externalId: 'impossible-sell',
          positionExternalId: 'p1',
          kind: 'sell',
          status: 'confirmed',
          submittedDate: '2026-11-02',
          beforeCutoff: true,
          applicationDate: '2026-11-02',
          settlementDate: '2026-11-03',
          shares: '5',
          amount: '9999',
          feeRate: '0',
          confirmedNav: '1.25',
          confirmedShares: '5',
          includedInSnapshot: true,
        },
      ],
    });
    const historyReview = await preview(cookie, history);
    expect(historyReview.accepted).toMatchObject([
      { kind: 'positions', externalId: 'p1', action: 'alreadyImported' },
      { kind: 'trades', externalId: 'later-buy', action: 'create' },
    ]);
    expect(historyReview.conflicts).toMatchObject([
      { kind: 'trades', externalId: 'impossible-sell', code: 'trade_execution_conflict' },
    ]);
    expect((await commit(cookie, history, historyReview.digest)).status).toBe(200);
    expect(await (await api(`/v1/positions/${positionId}`, cookie)).json()).toMatchObject({
      shares: '100.0000',
      totalCost: '84.21',
      realizedGain: '-3.42',
    });
  });

  it('isolates the owner and requires explicit resolution for a same-name channel or stale preview', async () => {
    const a = await webLogin('owner-a@example.test');
    const b = await webLogin('owner-b@example.test');
    expect(
      (
        await api('/v1/me/imports/preview', undefined, envelope('auth'), {
          Authorization: `Bearer ${a.split('=')[1]}`,
        })
      ).status,
    ).toBe(401);
    const mini = await api('/v1/auth/wechat/login', undefined, { code: 'other-device' });
    const { token } = (await mini.json()) as { token: string };
    expect(
      (await api('/v1/me/imports/preview', `bafang_session=${token}`, envelope('auth'))).status,
    ).toBe(401);
    expect(
      (await api('/v1/me/imports/preview', a, { ...envelope('owner'), userId: 'foreign' })).status,
    ).toBe(400);
    expect(
      (await api('/v1/me/imports/preview', a, envelope('auth'), { 'Sec-Fetch-Site': 'cross-site' }))
        .status,
    ).toBe(401);

    const aReview = await preview(
      a,
      envelope('identity', { channels: [{ externalId: 'c1', name: '未指定' }] }),
    );
    const foreignId = aReview.conflicts[0]!.targetId!;
    expect(aReview.conflicts[0]).toMatchObject({ code: 'channel_name_exists' });
    expect((await api('/v1/me/imports/identity', b)).status).toBe(404);
    const foreign = envelope('foreign', {
      channels: [{ externalId: 'c1', name: '未指定', existingChannelId: foreignId }],
    });
    expect((await preview(b, foreign)).conflicts).toMatchObject([
      { code: 'channel_target_unavailable' },
    ]);
    expect(
      (
        await commit(
          b,
          envelope('identity', { channels: [{ externalId: 'c1', name: '未指定' }] }),
          aReview.digest,
        )
      ).status,
    ).toBe(409);
    const link = await preview(a, { ...foreign, batchId: 'resolved' });
    expect(link.accepted).toEqual([
      { kind: 'channels', externalId: 'c1', action: 'link', targetId: foreignId },
    ]);

    const input = envelope('stale', { channels: [{ externalId: 'c2', name: '后来创建' }] });
    const first = await preview(a, input);
    expect((await api('/v1/channels', a, { name: '后来创建' })).status).toBe(201);
    expect((await commit(a, input, first.digest)).status).toBe(409);
    const refreshed = await preview(a, input);
    expect(refreshed.conflicts).toMatchObject([{ code: 'channel_name_exists' }]);
    expect(refreshed.digest).not.toBe(first.digest);
  });

  it('rolls back earlier rows if persistence fails partway through a commit', async () => {
    const a = await webLogin('atomic@example.test');
    const input = envelope('atomic', {
      channels: [{ externalId: 'c1', name: '原子渠道' }],
      watchlist: [{ externalId: 'w1', kind: 'fund', code: '110020' }],
    });
    const reviewed = await preview(a, input);
    // A database rejection after channel insertion simulates a failure between writes.
    await db!.pool.query(
      "alter table watchlist_items add constraint import_test_rejection check (fund_code <> '110020')",
    );
    expect((await commit(a, input, reviewed.digest)).status).toBe(500);
    expect(await (await api('/v1/me/imports/atomic', a)).json()).toEqual(reviewed);
    expect(await (await api('/v1/channels', a)).json()).toMatchObject({
      items: expect.not.arrayContaining([expect.objectContaining({ name: '原子渠道' })]),
    });
    await db!.pool.query('alter table watchlist_items drop constraint import_test_rejection');
    expect((await commit(a, input, reviewed.digest)).status).toBe(200);
  });
});
