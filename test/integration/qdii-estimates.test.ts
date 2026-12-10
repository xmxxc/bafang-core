import { expect, it, vi } from 'vitest';
import { createApp, type AppDeps } from '../../src/app';
import { UpstreamError } from '../../src/market/upstream';
import { EstimateBatchSchema, type EstimateBatchResponse } from '../../src/routes/estimates';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { RecordedUpstream } from '../support/recorded-upstream';

const quote = {
  code: '017641',
  benchmark: 'sp500',
  currency: 'CNY',
  tradeDate: '2026-11-10',
  navDate: '2026-11-10',
  time: '2026-11-10T15:31:00Z',
  sourceName: 'Synthetic share valuation',
  value: '2.0370',
  base: { date: '2026-11-09', unitNav: '2.0000' },
  fx: {
    pair: 'USD/CNY',
    source: 'pboc_central_parity',
    base: { date: '2026-11-09', rate: '7.0000', publishedAt: '2026-11-09T01:15:00Z' },
    current: { date: '2026-11-10', rate: '7.0500', publishedAt: '2026-11-10T01:15:00Z' },
  },
};

function appAt(
  now: string | (() => string),
  provider?: AppDeps['qdiiValuationProvider'],
  navDate: string | (() => string) | null = quote.base.date,
  calendar = new ChineseTradingCalendar(['2026-10-01'], [2026]),
  missingMetadata: readonly string[] = [],
) {
  return createApp({
    clock: { now: () => new Date(typeof now === 'function' ? now() : now) },
    tradingCalendar: calendar,
    upstream: new RecordedUpstream((url) => {
      if (url.hostname === 'api.fund.eastmoney.com') {
        const FSRQ = typeof navDate === 'function' ? navDate() : navDate;
        return JSON.stringify({
          ErrCode: 0,
          Data: { LSJZList: FSRQ ? [{ FSRQ, DWJZ: '2.0000' }] : [] },
        });
      }
      if (url.hostname === 'fundmobapi.eastmoney.com') {
        const FCODE = url.searchParams.get('FCODE') ?? '';
        if (missingMetadata.includes(FCODE))
          return new UpstreamError('http_status', 'fixture metadata outage', 503);
        const names: Record<string, [string, string]> = {
          '017641': ['摩根标普500指数(QDII)人民币A', 'QDII-指数'],
          '003629': ['摩根全球多元配置(QDII-FOF)人民币A', 'QDII-混合'],
          '000001': ['合成境内基金', '混合型-灵活'],
          '508001': ['合成境内 REIT', 'REITs'],
          '999998': ['合成基金资料不完整', '未知类型'],
        };
        const [SHORTNAME, FTYPE] = names[FCODE] ?? [];
        return JSON.stringify({
          ErrCode: 0,
          Datas: SHORTNAME ? { FCODE, SHORTNAME, FTYPE } : null,
        });
      }
      throw new Error(`unexpected upstream request ${url.href}`);
    }),
    qdiiValuationProvider: provider,
  });
}

async function batch(
  app: ReturnType<typeof appAt>,
  codes = '017641',
): Promise<EstimateBatchResponse> {
  const res = await app.request(`/v1/funds/estimates?codes=${codes}`);
  expect(res.status).toBe(200);
  return EstimateBatchSchema.parse(await res.json());
}

function quoteOn(tradeDate: string, baseDate: string, time: string) {
  return {
    ...quote,
    tradeDate,
    navDate: tradeDate,
    time,
    base: { ...quote.base, date: baseDate },
    fx: {
      ...quote.fx,
      base: { ...quote.fx.base, date: baseDate, publishedAt: `${baseDate}T01:15:00Z` },
      current: { ...quote.fx.current, date: tradeDate, publishedAt: `${tradeDate}T01:15:00Z` },
    },
  };
}

it('returns a fund-level CNY reference valuation during the regular U.S. session', async () => {
  const app = appAt('2026-11-10T15:32:00Z', async () => quote);
  expect(await batch(app)).toMatchObject({
    marketStatus: 'closed',
    items: [
      {
        code: '017641',
        status: 'estimated',
        unavailableReason: null,
        latestNav: { navDate: '2026-11-09', unitNav: '2.0000' },
        qdii: {
          mappingStatus: 'verified',
          benchmark: 'sp500',
          shareCurrency: 'CNY',
          benchmarkTradeDate: '2026-11-10',
          valuationNavDate: '2026-11-10',
          shanghaiDate: '2026-11-10',
          domesticTradingDay: true,
          expectedBaseNavDate: '2026-11-09',
          observedAt: '2026-11-10T15:32:00.000Z',
        },
        estimate: {
          source: 'calculated',
          sourceName: 'Synthetic share valuation',
          fallback: true,
          referenceOnly: true,
          changePercent: 1.85,
          value: '2.0370',
          time: '2026-11-10T15:31:00.000Z',
        },
      },
    ],
  });
});

it.each([
  [
    '2026-07-10T13:31:00Z',
    '2026-07-10T13:30:00Z',
    '2026-07-10',
    '2026-07-09',
    '2026-07-10',
    'closed',
  ],
  [
    '2026-07-11T00:10:00+08:00',
    '2026-07-10T16:09:00Z',
    '2026-07-10',
    '2026-07-09',
    '2026-07-11',
    'holiday',
  ],
  [
    '2026-11-11T01:10:00+08:00',
    '2026-11-10T17:09:00Z',
    '2026-11-10',
    '2026-11-09',
    '2026-11-11',
    'pre_market',
  ],
])(
  'uses New York session and NAV dates at %s across time zones',
  async (now, time, tradeDate, baseDate, shanghaiDate, marketStatus) => {
    const app = appAt(now, async () => quoteOn(tradeDate, baseDate, time), baseDate);
    expect(await batch(app)).toMatchObject({
      marketStatus,
      items: [
        {
          status: 'estimated',
          qdii: {
            benchmarkMarketStatus: 'trading',
            benchmarkTradeDate: tradeDate,
            valuationNavDate: tradeDate,
            shanghaiDate,
            expectedBaseNavDate: baseDate,
          },
        },
      ],
    });
  },
);

it('returns the foreign pre-market status until the actual winter open', async () => {
  const app = appAt('2026-11-10T14:29:59Z', async () => {
    throw new Error('before open');
  });
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'pre_market',
    unavailableReason: 'foreign_pre_market',
    estimate: null,
    latestNav: { navDate: '2026-11-09' },
  });
});

it('recognizes Thanksgiving as a U.S. holiday on an A-share trading date', async () => {
  const app = appAt('2026-11-26T15:32:00Z', undefined, '2026-11-25');
  expect(await batch(app)).toMatchObject({
    marketStatus: 'closed',
    items: [
      {
        status: 'holiday',
        unavailableReason: 'foreign_holiday',
        estimate: null,
        qdii: {
          benchmarkLocalDate: '2026-11-26',
          benchmarkTradeDate: null,
          domesticTradingDay: true,
        },
        latestNav: { navDate: '2026-11-25' },
      },
    ],
  });
});

it('uses the official NYSE/Nasdaq early close on the day after Thanksgiving', async () => {
  const now = '2026-11-27T18:20:00Z';
  const closing = quoteOn('2026-11-27', '2026-11-25', '2026-11-27T18:00:00Z');
  expect((await batch(appAt(now, async () => closing, '2026-11-25'))).items[0]).toMatchObject({
    status: 'estimated',
    qdii: { benchmarkMarketStatus: 'closed', expectedBaseNavDate: '2026-11-25' },
  });
  const afterClose = { ...closing, time: '2026-11-27T18:00:00.001Z' };
  expect((await batch(appAt(now, async () => afterClose, '2026-11-25'))).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'valuation_quote_time_invalid',
    estimate: null,
  });
  const subMillisecond = { ...closing, time: '2026-11-27T18:00:00.0009Z' };
  expect(
    (await batch(appAt(now, async () => subMillisecond, '2026-11-25'))).items[0],
  ).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'valuation_quote_invalid',
    estimate: null,
  });
});

it('keeps a U.S. session on a Chinese holiday and leaves the fund valuation date unverified', async () => {
  const candidate = quoteOn('2026-10-01', '2026-09-30', '2026-10-01T14:00:00Z');
  const provider = vi.fn(async () => candidate);
  const app = appAt('2026-10-01T14:01:00Z', provider, '2026-09-30');
  expect(await batch(app, '017641,000001,003629')).toMatchObject({
    marketStatus: 'holiday',
    items: [
      {
        code: '017641',
        status: 'unavailable',
        unavailableReason: 'valuation_nav_date_unverified',
        estimate: null,
        qdii: {
          benchmarkMarketStatus: 'trading',
          domesticTradingDay: false,
          valuationNavDate: null,
        },
        latestNav: { navDate: '2026-09-30' },
      },
      { code: '000001', status: 'holiday', estimate: null },
      {
        code: '003629',
        status: 'unavailable',
        unavailableReason: 'market_mapping_unknown',
        estimate: null,
        qdii: {
          mappingStatus: 'unknown',
          benchmarkMarketStatus: 'unknown',
          benchmark: null,
          shareCurrency: null,
        },
        latestNav: { navDate: '2026-09-30' },
      },
    ],
  });
  expect(provider).not.toHaveBeenCalled();
});

it('does not skip an intervening U.S. session with an unverified fund NAV date', async () => {
  const app = appAt(
    '2026-10-08T14:01:00Z',
    undefined,
    '2026-09-30',
    new ChineseTradingCalendar(['2026-10-07'], [2026]),
  );
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'base_nav_date_unverified',
    estimate: null,
    latestNav: { navDate: '2026-09-30' },
    qdii: { previousBenchmarkTradeDate: '2026-10-07', expectedBaseNavDate: null },
  });
});

it('keeps Friday New York / Saturday Shanghai funds unclassified when metadata is missing', async () => {
  const app = appAt('2026-12-11T16:50:00Z', undefined, '2026-12-10', undefined, ['021277']);
  const unknown = {
    status: 'unavailable',
    unavailableReason: 'fund_metadata_unavailable',
    latestNav: { navDate: '2026-12-10', unitNav: '2.0000' },
  };
  expect(await batch(app, '021277,018147,999998,000001,508001')).toEqual({
    marketStatus: 'holiday',
    time: '2026-12-11T16:50:00.000Z',
    items: [
      { code: '021277', estimate: null, ...unknown },
      { code: '018147', estimate: null, ...unknown },
      { code: '999998', estimate: null, ...unknown },
      { code: '000001', status: 'holiday', estimate: null },
      { code: '508001', status: 'holiday', estimate: null },
    ],
  });
  const intraday = await app.request('/v1/funds/021277/estimates/intraday');
  expect(intraday.status).toBe(200);
  expect(await intraday.json()).toMatchObject({ ...unknown, points: [], tradeDate: '2026-12-12' });
});

it('preserves a verified cached NAV during an upstream outage with missing classification', async () => {
  let navAvailable = true;
  const app = appAt('2026-12-11T16:50:00Z', undefined, () => {
    if (!navAvailable) throw new UpstreamError('http_status', 'fixture NAV outage', 503);
    return '2026-12-10';
  });
  const nav = await app.request('/v1/funds/018147/nav');
  expect(nav.status).toBe(200);
  navAvailable = false;
  expect((await batch(app, '018147')).items).toEqual([
    {
      code: '018147',
      estimate: null,
      status: 'unavailable',
      unavailableReason: 'fund_metadata_unavailable',
      latestNav: { navDate: '2026-12-10', unitNav: '2.0000' },
    },
  ]);
});

it.each([
  ['2029-01-02T15:32:00Z', '2028-12-29'],
  ['2026-01-02T15:32:00Z', '2025-12-31'],
])(
  'fails closed for an uncovered current or previous foreign session at %s',
  async (now, previous) => {
    const result = (await batch(appAt(now, undefined, previous))).items[0];
    expect(result).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'foreign_calendar_uncovered',
      estimate: null,
      latestNav: { navDate: previous },
    });
  },
);

it.each([
  ['2027-01-04T15:32:00Z', '2027-01-04', '2026-12-31'],
  ['2027-12-31T15:32:00Z', '2027-12-31', '2027-12-30'],
  ['2028-01-03T15:32:00Z', '2028-01-03', '2027-12-31'],
])('keeps the verified sessions on both sides of New Year at %s', async (now, date, previous) => {
  const app = appAt(now, undefined, previous, new ChineseTradingCalendar([], [2026, 2027, 2028]));
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'valuation_source_unconfigured',
    qdii: {
      benchmarkMarketStatus: 'trading',
      benchmarkTradeDate: date,
      previousBenchmarkTradeDate: previous,
    },
  });
});

it('accepts the July 3, 2028 half-day close and rejects an intraday point after it becomes stale', async () => {
  const now = '2028-07-03T17:01:00Z';
  const closing = quoteOn('2028-07-03', '2028-06-30', '2028-07-03T17:00:00Z');
  const calendar = new ChineseTradingCalendar([], [2028]);
  expect(
    (await batch(appAt(now, async () => closing, '2028-06-30', calendar))).items[0],
  ).toMatchObject({
    status: 'estimated',
    qdii: { benchmarkMarketStatus: 'closed', expectedBaseNavDate: '2028-06-30' },
  });
  const intraday = { ...closing, time: '2028-07-03T16:59:59Z' };
  expect(
    (await batch(appAt(now, async () => intraday, '2028-06-30', calendar))).items[0],
  ).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'valuation_quote_time_invalid',
    qdii: { benchmarkMarketStatus: 'closed' },
  });
});

it('does not infer a Chinese trading day when Shanghai calendar coverage is missing', async () => {
  const app = appAt('2026-11-10T15:32:00Z', undefined, '2026-11-09', new ChineseTradingCalendar());
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'domestic_calendar_uncovered',
    estimate: null,
    qdii: { domesticTradingDay: null, benchmarkMarketStatus: 'trading' },
  });
});

it('requires the intervening official NAV even when its value equals the older NAV', async () => {
  const old = { ...quote, base: { date: '2026-11-06', unitNav: '2.0000' } };
  const app = appAt('2026-11-10T15:32:00Z', async () => old, old.base.date);
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'base_nav_pending',
    estimate: null,
    latestNav: { navDate: '2026-11-06', unitNav: '2.0000' },
    qdii: { expectedBaseNavDate: '2026-11-09' },
  });
});

it('reads the latest formal NAV again when it changes between QDII estimates', async () => {
  let officialDate = '2026-11-09';
  const app = appAt(
    '2026-11-10T21:01:00Z',
    async () => ({ ...quote, time: '2026-11-10T21:00:00Z' }),
    () => officialDate,
  );
  expect((await batch(app)).items[0]?.status).toBe('estimated');
  officialDate = '2026-11-10';
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'official_nav_already_published',
    estimate: null,
    latestNav: { navDate: officialDate },
  });
});

it('uses source return time when a valid market observation follows request start', async () => {
  let now = '2026-11-10T15:30:00Z';
  const app = appAt(
    () => now,
    async () => {
      now = '2026-11-10T15:32:00Z';
      return quote;
    },
  );
  expect(await batch(app)).toMatchObject({
    time: '2026-11-10T15:30:00.000Z',
    items: [
      {
        status: 'estimated',
        qdii: { observedAt: '2026-11-10T15:32:00.000Z' },
        estimate: { time: '2026-11-10T15:31:00.000Z' },
      },
    ],
  });
});

it.each<[string, AppDeps['qdiiValuationProvider']]>([
  ['valuation_source_unconfigured', undefined],
  ['valuation_quote_missing', async () => null],
  [
    'valuation_source_error',
    async () => {
      throw new UpstreamError('http_status', 'synthetic upstream error', 503);
    },
  ],
  ['valuation_quote_invalid', async () => ({ benchmark: 'sp500', changePercent: 1.85 })],
  ['valuation_quote_invalid', async () => ({ ...quote, code: '017642', currency: 'USD' })],
  ['valuation_quote_invalid', async () => ({ ...quote, navDate: '2026-11-11' })],
  ['base_nav_mismatch', async () => ({ ...quote, base: { ...quote.base, unitNav: '1.9999' } })],
  ['base_nav_mismatch', async () => ({ ...quote, base: { ...quote.base, date: '2026-11-06' } })],
  ['valuation_quote_time_invalid', async () => ({ ...quote, time: '2026-11-10T15:32:00.001Z' })],
  ['valuation_quote_time_invalid', async () => ({ ...quote, time: '2026-11-10T15:26:59Z' })],
  ['fx_evidence_missing', async () => ({ ...quote, fx: undefined })],
  ['fx_evidence_invalid', async () => ({ ...quote, fx: { ...quote.fx, pair: 'USD/CNH' } })],
  ['fx_evidence_invalid', async () => ({ ...quote, fx: { ...quote.fx, current: quote.fx.base } })],
  [
    'fx_evidence_invalid',
    async () => ({
      ...quote,
      fx: { ...quote.fx, current: { ...quote.fx.current, publishedAt: '2026-11-10T15:32:00Z' } },
    }),
  ],
])(
  'returns %s with latest official NAV for inadequate source input (%#)',
  async (unavailableReason, provider) => {
    const app = appAt('2026-11-10T15:32:00Z', provider);
    expect((await batch(app)).items[0]).toMatchObject({
      status: 'unavailable',
      unavailableReason,
      estimate: null,
      latestNav: { navDate: '2026-11-09', unitNav: '2.0000' },
    });
  },
);

it('reports missing official NAV independently of the indicative source', async () => {
  const app = appAt('2026-11-10T15:32:00Z', async () => quote, null);
  expect((await batch(app)).items[0]).toMatchObject({
    status: 'unavailable',
    unavailableReason: 'official_nav_missing',
    estimate: null,
    latestNav: null,
  });
});

it('returns the official NAV when the adapter stalls past its deadline', async () => {
  vi.useFakeTimers();
  try {
    const provider = vi.fn(({ signal }: { signal: AbortSignal }) => {
      expect(signal.aborted).toBe(false);
      return new Promise<never>(() => {});
    });
    const result = batch(appAt('2026-11-10T15:32:00Z', provider));
    await vi.waitFor(() => expect(provider).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect((await result).items[0]).toMatchObject({
      status: 'unavailable',
      unavailableReason: 'valuation_source_timeout',
      estimate: null,
      latestNav: { navDate: '2026-11-09', unitNav: '2.0000' },
    });
    expect(provider.mock.calls[0]?.[0].signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('exposes share metadata on fund detail and NAV fallback on the intraday endpoint', async () => {
  const app = appAt('2026-11-10T16:10:00Z', async () => quote);
  const detail = await app.request('/v1/funds/017641');
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({
    category: 'qdii',
    qdii: {
      benchmark: 'sp500',
      performanceBenchmark: '标普500指数收益率（经汇率调整后）×95% + 银行活期存款利率（税后）×5%',
      shareCurrency: 'CNY',
    },
  });
  const intraday = await app.request('/v1/funds/017641/estimates/intraday');
  expect(intraday.status).toBe(200);
  expect(await intraday.json()).toMatchObject({
    status: 'unavailable',
    tradeDate: '2026-11-11',
    points: [],
    calculation: null,
    unavailableReason: 'intraday_series_unsupported',
    latestNav: { navDate: '2026-11-09' },
    qdii: { valuationNavDate: '2026-11-10' },
  });
});
