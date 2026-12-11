import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { UpstreamError } from '../../src/market/upstream';
import { memoryMarketSnapshots } from '../support/market-snapshots';
import { ChineseTradingCalendar } from '../../src/trading-calendar';

const now = '2026-12-11T07:20:00Z';
const quote = '2026-12-11T07:00:00.000Z';
const seconds = Date.parse(quote) / 1000;
const paths = {
  breadth: '/v1/market/breadth',
  leaders: '/v1/market/leaders',
  flow: '/v1/market/industry-fund-flow',
};

function quoteLine(
  symbol: string,
  change: number | string,
  volume = 20_000,
  price?: string,
  time = '20261211150000',
) {
  const fields = Array<string>(33).fill('');
  fields[1] = symbol;
  fields[2] = symbol.slice(2);
  fields[3] = price ?? (typeof change === 'number' ? (10 * (1 + change / 100)).toFixed(4) : '10');
  fields[4] = '10';
  fields[6] = String(volume);
  fields[30] = time;
  fields[32] = String(change);
  return `v_${symbol}="${fields.join('~')}";`;
}

const stockQuotes = {
  bj830002: quoteLine('bj830002', 88),
  bj920001: quoteLine('bj920001', 7.5),
  bj920002: quoteLine('bj920002', -4),
  bj920003: quoteLine('bj920003', 20, 20_000, '12', '20261210150000'),
  sh600001: quoteLine('sh600001', 1.25),
  sh600002: quoteLine('sh600002', '-', 0),
  sh600003: quoteLine('sh600003', 0, 0),
  sh688001: quoteLine('sh688001', 0),
  sh688002: quoteLine('sh688002', 0, 20_000, '10.0001'),
  sh900001: quoteLine('sh900001', 88),
  sz000001: quoteLine('sz000001', -2),
  sz001001: quoteLine('sz001001', 88),
  sz302001: quoteLine('sz302001', 0),
};

const quotes: Record<string, string> = stockQuotes;

function industry(code: string, change: unknown, net: number) {
  return {
    BOARD_INNER_CODE: code.slice(2),
    BOARD_TYPE: '2',
    INDEX_CODE: code,
    BOARD_NAME: code,
    CHANGE_RATE: change,
    MAIN_NETINFLOW: net,
    EXTRA_LARGE: net * 0.75,
    LARGE: net * 0.25,
    QUOTE_STAMP: seconds,
  };
}

function report(rows: object[], count = rows.length, pages = 1) {
  return JSON.stringify({ success: true, code: 0, result: { pages, count, data: rows } });
}

async function seedBreadth(
  store: ReturnType<typeof memoryMarketSnapshots>,
  tradeDate: string,
  quoteTime: string | null,
  invalid: object = {},
) {
  const metadata = { tradeDate, quoteTime };
  await store.claim(1, 'fixture');
  await store.publish('fixture', [
    [
      'breadth:sh',
      {
        ...metadata,
        collectedAt: quoteTime ?? now,
        payload: {
          ...metadata,
          time: quoteTime ?? now,
          source: 'tencent',
          scope: 'sh',
          up: 1,
          down: 0,
          flat: 0,
          total: 1,
          excluded: 0,
          ...invalid,
        },
      },
    ],
  ]);
  await store.release('fixture');
}

function scenario(
  override: (url: URL) => Promise<string | void> = async () => undefined,
  store = memoryMarketSnapshots(),
) {
  let time = new Date(now);
  const fetchText = vi.fn(async ({ url }: { url: string }) => {
    const parsed = new URL(url);
    const result = await override(parsed);
    if (result !== undefined) return result;
    if (parsed.pathname.endsWith('getHQNodeStockCount'))
      return JSON.stringify(Object.keys(stockQuotes).length);
    if (parsed.pathname.endsWith('getHQNodeData')) {
      return JSON.stringify(
        Object.keys(stockQuotes)
          .sort()
          .map((symbol) => ({ symbol })),
      );
    }
    if (parsed.hostname === 'qt.gtimg.cn') {
      return parsed.pathname
        .slice(3)
        .split(',')
        .map((symbol) => quotes[symbol])
        .join('\n');
    }
    const rows = [
      industry('BK0001', -0.2, 198_000_000),
      industry('BK0002', 2.25, -300_000_000),
      industry('BK0003', 0, 0),
      industry('BK0004', null, 4_000_000),
    ];
    return report(rows);
  });
  const app = createApp({
    clock: { now: () => time },
    tradingCalendar: new ChineseTradingCalendar([]),
    publicMarketStore: store,
    upstream: {
      fetchText: (request) => {
        const url = new URL(request.url);
        if (/^\/q=(sh000001|sz399001|sz399006|hkHSI)/.test(url.pathname)) {
          return Promise.resolve('');
        }
        if (url.hostname.includes('10jqka.com.cn')) {
          return Promise.reject(new UpstreamError('bad_response', 'index fixture omitted'));
        }
        return fetchText(request);
      },
    },
  });
  return {
    app,
    refresh: app.refreshPublicMarket!,
    fetchText,
    setTime: (iso: string) => (time = new Date(iso)),
  };
}

describe('首页行情 HTTP 接口', () => {
  it.each([
    { scope: 'sz' },
    { up: 2 },
    { up: 0, total: 0 },
    { source: 'eastmoney' },
    { tradeDate: '2026-12-10' },
    { quoteTime: '2026-12-11T06:59:00Z' },
  ])('拒绝沪市家数快照的错误内容 %j', async (invalid) => {
    const store = memoryMarketSnapshots();
    await seedBreadth(store, '2026-12-11', quote, invalid);
    const { app, fetchText } = scenario(undefined, store);
    const response = await app.request(paths.breadth + '?scope=sh');
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: 'upstream_unavailable' } });
    expect(fetchText).not.toHaveBeenCalled();
  });

  it('拒绝只有交易日的腾讯家数以及放错 key 的领涨榜', async () => {
    const store = memoryMarketSnapshots();
    await seedBreadth(store, '2026-12-11', null);
    await store.claim(2, 'fixture');
    const metadata = { tradeDate: '2026-12-11', quoteTime: quote };
    await store.publish('fixture', [
      [
        'leaders:stock',
        {
          ...metadata,
          collectedAt: now,
          payload: {
            ...metadata,
            source: 'eastmoney',
            type: 'industry',
            time: now,
            excluded: 0,
            gainers: [],
            losers: [],
          },
        },
      ],
    ]);
    await store.release('fixture');
    const { app, fetchText } = scenario(undefined, store);
    expect((await app.request(paths.breadth + '?scope=sh')).status).toBe(502);
    expect((await app.request(paths.leaders + '?type=stock')).status).toBe(502);
    expect(fetchText).not.toHaveBeenCalled();
  });

  it('15:11 上游恢复后补齐 A 股收盘快照，随后保留各模块时间', async () => {
    const store = memoryMarketSnapshots();
    await seedBreadth(store, '2026-12-11', '2026-12-11T06:59:00Z');
    let offline = true;
    const { app, refresh, fetchText, setTime } = scenario(async () => {
      if (offline) throw new UpstreamError('timeout', 'fixture outage');
    }, store);
    for (let minute = 0; minute <= 10; minute++) {
      setTime(`2026-12-11T07:${String(minute).padStart(2, '0')}:00Z`);
      await refresh();
    }
    expect((await app.request(paths.breadth)).status).toBe(502);
    expect(await (await app.request(paths.breadth + '?scope=sh')).json()).toMatchObject({
      quoteTime: '2026-12-11T06:59:00Z',
    });
    offline = false;
    setTime('2026-12-11T07:11:00Z');
    await refresh();
    for (const path of Object.values(paths)) {
      expect(await (await app.request(path)).json()).toMatchObject({
        tradeDate: '2026-12-11',
        quoteTime: quote,
      });
    }
    expect(await (await app.request(paths.breadth + '?scope=sh')).json()).toMatchObject({
      quoteTime: quote,
    });
    fetchText.mockClear();
    setTime('2026-12-11T07:12:00Z');
    await refresh();
    expect(fetchText).not.toHaveBeenCalled();
  });

  it('错过整个交易日后用前一交易日遗留的快照识别待补模块', async () => {
    const store = memoryMarketSnapshots();
    await seedBreadth(store, '2026-12-10', '2026-12-10T07:00:00.000Z');
    const { app, refresh, setTime } = scenario(undefined, store);
    setTime('2026-12-14T01:08:00Z');
    await refresh();
    expect(await (await app.request(paths.breadth + '?scope=sh')).json()).toMatchObject({
      tradeDate: '2026-12-11',
      quoteTime: quote,
    });
  });

  it('休市期间坏数据按 15 分钟节奏重试', async () => {
    const { refresh, fetchText, setTime } = scenario(async () => '');
    setTime('2026-12-12T03:02:00Z');
    await refresh();
    expect(fetchText).toHaveBeenCalled();
    fetchText.mockClear();
    setTime('2026-12-12T03:03:00Z');
    await refresh();
    expect(fetchText).not.toHaveBeenCalled();
    setTime('2026-12-12T03:15:00Z');
    await refresh();
    expect(fetchText).toHaveBeenCalled();
  });

  it('逐行剔除缺代码行业并按整数分核验两分钱边界', async () => {
    const { app, refresh } = scenario(async (url) => {
      if (!url.searchParams.has('extraCols')) return;
      const base = {
        ...industry('BK0001', 1, 150000000.03),
        EXTRA_LARGE: 100000000,
        LARGE: 50000000.01,
      };
      return report([
        base,
        { ...base, BOARD_INNER_CODE: '02', INDEX_CODE: null },
        { ...base, BOARD_INNER_CODE: '03', INDEX_CODE: 'BK0003', MAIN_NETINFLOW: 150000000.04 },
      ]);
    });
    await refresh();
    expect(await (await app.request(paths.flow)).json()).toMatchObject({
      excluded: 2,
      inflows: [{ code: 'BK0001', netInflowYuan: 150000000.03 }],
    });
    expect(await (await app.request(paths.leaders)).json()).toMatchObject({ excluded: 1 });
  });

  it('周末查询剔除跨日伪时间和幅度矛盾的股票', async () => {
    const { app, refresh, setTime } = scenario(async (url) => {
      if (!url.pathname.startsWith('/q=bj')) return;
      return [
        quoteLine('bj920001', 88, 100, '10.01'),
        quoteLine('bj920002', 1, 100, '10.1', '20261211240000'),
        quoteLine('bj920003', 2),
      ].join('\n');
    });
    setTime('2026-12-12T04:00:00Z');
    await refresh();
    expect(await (await app.request(paths.breadth + '?scope=bj')).json()).toMatchObject({
      excluded: 2,
      total: 1,
      up: 1,
      quoteTime: quote,
    });
  });

  it('午休边界解除新浪名册的失败退避', async () => {
    let attempts = 0;
    const { refresh, setTime } = scenario(async (url) => {
      if (url.pathname.endsWith('getHQNodeStockCount') && ++attempts === 1)
        throw new UpstreamError('bad_response', 'unavailable');
    });
    setTime('2026-12-11T03:29:59Z');
    await refresh();
    setTime('2026-12-11T03:30:00Z');
    await refresh();
    expect(attempts).toBe(2);
  });

  it('覆盖沪深北，排除停牌、缺涨跌、过期报价和非 A 股，并发请求复用行情', async () => {
    const { app, refresh, fetchText } = scenario();
    await refresh();
    const [all, sh, bj, stockLeaders] = await Promise.all([
      app.request(paths.breadth),
      app.request(paths.breadth + '?scope=sh'),
      app.request(paths.breadth + '?scope=bj'),
      app.request(paths.leaders + '?type=stock'),
    ]);
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual({
      scope: 'all',
      up: 3,
      down: 2,
      flat: 2,
      total: 7,
      excluded: 3,
      source: 'tencent',
      tradeDate: '2026-12-11',
      quoteTime: quote,
      time: '2026-12-11T07:20:00.000Z',
    });
    expect(await sh.json()).toMatchObject({ scope: 'sh', up: 2, down: 0, flat: 1 });
    expect(await bj.json()).toMatchObject({ scope: 'bj', up: 1, down: 1, flat: 0 });
    expect(await stockLeaders.json()).toMatchObject({
      type: 'stock',
      gainers: [
        { code: '920001', exchange: 'bj', changePercent: 7.5 },
        { code: '600001', exchange: 'sh', changePercent: 1.25 },
      ],
      losers: [{ code: '920002' }, { code: '000001' }],
    });
    expect(fetchText).toHaveBeenCalledTimes(6);
  });

  it('逐模块处理字段缺失，资金按净额方向和元单位独立排行', async () => {
    const { app, refresh, fetchText } = scenario();
    await refresh();
    const leaders = await app.request(paths.leaders);
    expect(await leaders.json()).toMatchObject({
      type: 'industry',
      excluded: 1,
      source: 'eastmoney',
      gainers: [{ code: 'BK0002', changePercent: 2.25 }],
      losers: [{ code: 'BK0001', changePercent: -0.2 }],
    });
    const flow = await app.request(paths.flow);
    expect(await flow.json()).toMatchObject({
      excluded: 0,
      inflows: [
        { code: 'BK0001', netInflowYuan: 198_000_000 },
        { code: 'BK0004', netInflowYuan: 4_000_000 },
      ],
      outflows: [{ code: 'BK0002', netInflowYuan: -300_000_000 }],
    });
    expect(fetchText).toHaveBeenCalledTimes(6);
  });

  it('拒绝不完整的全市场，同时保留其他市场和模块，失败退避后重试', async () => {
    let unavailable = true;
    const { app, refresh, setTime } = scenario(async (url) => {
      if (unavailable && url.pathname.startsWith('/q=bj')) {
        return stockQuotes.bj920001;
      }
    });
    await refresh();
    expect((await app.request(paths.breadth)).status).toBe(502);
    expect((await app.request(paths.breadth + '?scope=sz')).status).toBe(200);
    expect((await app.request(paths.flow)).status).toBe(200);
    unavailable = false;
    expect((await app.request(paths.breadth)).status).toBe(502);
    setTime('2026-12-11T07:22:01Z');
    await refresh();
    expect((await app.request(paths.breadth)).status).toBe(200);
  });

  it('保留有效行业涨跌，有冲突或缺分档的资金返回缺数', async () => {
    const { app, refresh, fetchText } = scenario(async (url) => {
      if (!url.searchParams.has('extraCols')) return;
      return report([
        industry('BK0001', 1, 10_000),
        { ...industry('BK0001', 1, 20_000), BOARD_INNER_CODE: '0011' },
        { ...industry('BK0002', 1, 1_000), EXTRA_LARGE: undefined },
        { ...industry('BK0003', 1, 1_000), BOARD_NAME: null },
      ]);
    });
    await refresh();
    const [leaders, flow] = await Promise.all([
      app.request(paths.leaders),
      app.request(paths.flow),
    ]);
    expect(leaders.status).toBe(200);
    expect(await leaders.json()).toMatchObject({
      gainers: [{ code: 'BK0001' }, { code: 'BK0002' }],
      excluded: 2,
    });
    expect(flow.status).toBe(502);
    expect(await flow.json()).toMatchObject({ error: { code: 'upstream_unavailable' } });
    expect(fetchText).toHaveBeenCalledTimes(6);
  });

  it('累计所有页，校验资金组成并保留只有交易日的行情', async () => {
    const { app, refresh } = scenario(async (url) => {
      if (!url.searchParams.has('extraCols')) return;
      const day = { QUOTE_STAMP: 0, TRADE_DATE: 20261211 };
      const board = { ...industry('BK0001', 1, 10_000), ...day };
      return url.searchParams.get('p') === '1'
        ? report([board, { ...industry('BK0002', 1, 99), ...day, LARGE: '-' }], 4, 2)
        : report(
            [
              { ...board, BOARD_INNER_CODE: '0010' },
              { ...industry('BK0003', -1, -20_000), ...day },
            ],
            4,
            2,
          );
    });
    await refresh();
    const response = await app.request(paths.flow);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      quoteTime: null,
      excluded: 2,
      inflows: [{ code: 'BK0001', netInflowYuan: 10000 }],
      outflows: [{ code: 'BK0003', netInflowYuan: -20000 }],
    });
  });

  it('行业报表超时时个股仍可用，并限制行业等待时间', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { app, refresh, fetchText } = scenario(async (url) => {
        if (url.searchParams.has('extraCols')) return new Promise(() => {});
      });
      const pending = refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect((await app.request(paths.leaders + '?type=stock')).status).toBe(200);
      await vi.advanceTimersByTimeAsync(7_001);
      await pending;
      expect((await app.request(paths.flow)).status).toBe(502);
      expect(fetchText).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('只接受预期交易日，周末及下一个盘前保留收盘快照', async () => {
    const { app, refresh, setTime } = scenario();
    setTime('2026-12-12T03:00:00Z');
    await refresh();
    expect(await (await app.request(paths.breadth)).json()).toMatchObject({
      tradeDate: '2026-12-11',
    });
    setTime('2026-12-14T01:29:59Z');
    expect((await app.request(paths.breadth)).status).toBe(200);
    setTime('2026-12-14T01:30:00Z');
    await refresh();
    expect(await (await app.request(paths.breadth)).json()).toMatchObject({
      tradeDate: '2026-12-11',
      quoteTime: quote,
    });
  });

  it('在实时 OpenAPI 中发布匿名 GET、默认值与各自的错误响应', async () => {
    const { app } = scenario();
    const response = await app.request('/v1/openapi');
    const doc = (await response.json()) as {
      paths: Record<
        string,
        {
          get: {
            security?: unknown;
            responses: Record<string, unknown>;
            parameters?: { schema: { default?: string } }[];
          };
        }
      >;
    };
    for (const path of Object.values(paths)) {
      const route = doc.paths[path]?.get;
      expect(route?.security).toBeUndefined();
      expect(Object.keys(route?.responses ?? {}).sort()).toEqual([
        '200',
        '400',
        '429',
        '500',
        '502',
      ]);
    }
    expect(doc.paths[paths.breadth]?.get.parameters?.[0]?.schema.default).toBe('all');
    expect(doc.paths[paths.leaders]?.get.parameters?.[0]?.schema.default).toBe('industry');
    expect((await app.request(paths.flow + '?scope=sh')).status).toBe(400);
    expect((await app.request(paths.breadth + '?date=2026-12-11')).status).toBe(400);
  });

  it('东财明确限流时不访问另一节点，并与现有市场路由共享限流', async () => {
    const { app, refresh, fetchText } = scenario(async (url) => {
      if (url.hostname === 'datacenter.eastmoney.com') {
        throw new UpstreamError('http_status', 'limited', 429);
      }
    });
    expect((await app.request(paths.breadth + '?scope=cn')).status).toBe(400);
    expect((await app.request(paths.leaders + '?type=sector')).status).toBe(400);
    await refresh();
    expect((await app.request(paths.flow)).status).toBe(502);
    expect((await app.request(paths.flow)).status).toBe(502);
    expect(
      fetchText.mock.calls.filter(([request]) => request.url.includes('eastmoney.com')),
    ).toHaveLength(1);
    for (let i = 0; i < 56; i++) {
      expect((await app.request('/v1/market/status')).status).toBe(200);
    }
    const limited = await app.request(paths.breadth);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
  });
});
