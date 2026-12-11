import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { UpstreamError } from '../../src/market/upstream';
import { ChineseTradingCalendar } from '../../src/trading-calendar';

const now = '2026-12-11T07:20:00Z';
const quote = '2026-12-11T07:00:00.000Z';
const seconds = Date.parse(quote) / 1000;
const paths = {
  breadth: '/v1/market/breadth',
  leaders: '/v1/market/leaders',
  flow: '/v1/market/industry-fund-flow',
};

function stock(code: string, market: number, change: unknown, amount = 20000) {
  return {
    f12: code,
    f13: market,
    f14: code,
    f2: typeof change === 'number' ? 10 * (1 + change / 100) : 10,
    f18: 10,
    f3: change,
    f6: amount,
    f124: seconds,
  };
}

function industry(code: string, change: unknown, net: number) {
  return {
    f12: code,
    f14: code,
    f3: change,
    f62: net,
    f66: net * 0.75,
    f72: net * 0.25,
    f124: seconds,
  };
}

function scenario(override: (url: URL) => Promise<string | void> = async () => undefined) {
  let time = new Date(now);
  const fetchText = vi.fn(async ({ url }: { url: string }) => {
    const parsed = new URL(url);
    const result = await override(parsed);
    if (result !== undefined) return result;
    const filter = parsed.searchParams.get('fs')!;
    let rows;
    if (filter.startsWith('m:1')) {
      rows = [
        stock('600001', 1, 1.25),
        stock('688001', 1, 0),
        stock('600002', 1, '-', 0),
        stock('600003', 1, 0, 0),
        stock('900001', 1, 88),
        { ...stock('688002', 1, 0), f2: 300.01, f18: 300 },
      ];
    } else if (filter.includes('t:81')) {
      rows = [stock('920001', 0, 7.5), stock('920002', 0, -4), stock('830002', 0, 88)];
    } else if (filter.startsWith('m:0')) {
      rows = [stock('000001', 0, -2), stock('302001', 0, 0), stock('001001', 0, 88)];
    } else {
      rows = [
        industry('BK0001', -0.2, 198_000_000),
        industry('BK0002', 2.25, -300_000_000),
        industry('BK0003', 0, 0),
        industry('BK0004', null, 4_000_000),
      ];
    }
    return JSON.stringify({ rc: 0, data: { total: rows.length, diff: rows } });
  });
  const app = createApp({
    clock: { now: () => time },
    tradingCalendar: new ChineseTradingCalendar([]),
    upstream: { fetchText },
  });
  return { app, fetchText, setTime: (iso: string) => (time = new Date(iso)) };
}

describe('首页行情 HTTP 接口', () => {
  it('覆盖沪深北，排除停牌、缺涨跌和非 A 股，并发请求复用行情', async () => {
    const { app, fetchText } = scenario();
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
      excluded: 5,
      source: 'eastmoney',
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
    expect(fetchText).toHaveBeenCalledTimes(3);
  });

  it('逐模块处理字段缺失，资金按净额方向和元单位独立排行', async () => {
    const { app } = scenario();
    const leaders = await app.request(paths.leaders);
    expect(await leaders.json()).toMatchObject({
      type: 'industry',
      excluded: 1,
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
  });

  it('拒绝不完整的全市场，同时保留其他市场和模块，失败退避后重试', async () => {
    let unavailable = true;
    const { app, setTime } = scenario(async (url) => {
      if (unavailable && url.searchParams.get('fs')?.includes('t:81')) {
        return JSON.stringify({ rc: 0, data: { total: 2, diff: [stock('920001', 0, 7.5)] } });
      }
    });
    expect((await app.request(paths.breadth)).status).toBe(502);
    expect((await app.request(paths.breadth + '?scope=sz')).status).toBe(200);
    expect((await app.request(paths.flow)).status).toBe(200);
    unavailable = false;
    expect((await app.request(paths.breadth)).status).toBe(502);
    setTime('2026-12-11T07:20:11Z');
    expect((await app.request(paths.breadth)).status).toBe(200);
  });

  it('累计所有页，校验资金组成并保留只有交易日的行情', async () => {
    const { app } = scenario(async (url) => {
      if (!url.searchParams.get('fields')?.includes('f62')) return;
      const day = { f124: 0, f297: 20261211 };
      const diff =
        url.searchParams.get('pn') === '1'
          ? {
              0: { ...industry('BK0001', 1, 10_000), ...day },
              1: { ...industry('BK0002', 1, 99), ...day, f72: '-' },
            }
          : [{ ...industry('BK0003', -1, -20_000), ...day }];
      return JSON.stringify({ rc: 0, data: { total: 3, diff } });
    });
    const response = await app.request(paths.flow);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      quoteTime: null,
      excluded: 1,
      inflows: [{ code: 'BK0001', netInflowYuan: 10000 }],
      outflows: [{ code: 'BK0003', netInflowYuan: -20000 }],
    });
  });

  it('超时只影响当前模块，并限制两次来源尝试的总等待', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const { app, fetchText } = scenario(async (url) => {
        if (url.searchParams.get('fields')?.includes('f62')) return new Promise(() => {});
      });
      const request = app.request(paths.flow);
      expect((await app.request(paths.leaders)).status).toBe(200);
      await vi.advanceTimersByTimeAsync(14_001);
      expect((await request).status).toBe(502);
      expect(fetchText).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('只接受预期交易日，周末及下一个盘前保留收盘快照', async () => {
    const { app, setTime } = scenario();
    setTime('2026-12-12T03:00:00Z');
    expect(await (await app.request(paths.breadth)).json()).toMatchObject({
      tradeDate: '2026-12-11',
    });
    setTime('2026-12-14T01:29:59Z');
    expect((await app.request(paths.breadth)).status).toBe(200);
    setTime('2026-12-14T01:30:00Z');
    expect((await app.request(paths.breadth)).status).toBe(502);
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

  it('行情主机失败时尝试东财延迟主机，并与现有市场路由共享限流', async () => {
    const { app } = scenario(async (url) => {
      if (url.hostname === 'push2.eastmoney.com') {
        throw new UpstreamError('http_status', 'limited', 429);
      }
    });
    expect((await app.request(paths.breadth + '?scope=cn')).status).toBe(400);
    expect((await app.request(paths.leaders + '?type=sector')).status).toBe(400);
    expect((await app.request(paths.flow)).status).toBe(200);
    for (let i = 0; i < 57; i++) {
      expect((await app.request('/v1/market/status')).status).toBe(200);
    }
    const limited = await app.request(paths.breadth);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
  });
});
