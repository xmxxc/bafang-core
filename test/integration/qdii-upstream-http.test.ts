import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { loadConfig } from '../../src/config';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import quote from '../fixtures/upstream/qdii/valuation-017641.json';

const endpoint = 'https://quotes.example.invalid/fund-valuation';
const asOf = '2026-12-10T16:30:00.000Z';
const path = '/v1/funds/estimates?codes=017641';
const latestNav = { navDate: '2026-12-09', unitNav: '2.0000' };
const navResponse = () =>
  Response.json({
    ErrCode: 0,
    Data: { LSJZList: [{ FSRQ: latestNav.navDate, DWJZ: latestNav.unitNav }] },
  });

function configuredApp(url?: string) {
  const config = loadConfig({
    NODE_ENV: 'production',
    PGPASSWORD: 'unused',
    QDII_VALUATION_URL: url,
  });
  return createApp({
    qdiiValuationUrl: config.QDII_VALUATION_URL,
    clock: { now: () => new Date(asOf) },
    tradingCalendar: new ChineseTradingCalendar([], [2026]),
  });
}

async function expectValuation(response: Response) {
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: [
      {
        status: 'estimated',
        latestNav,
        unavailableReason: null,
        estimate: {
          value: '2.0400',
          changePercent: 2,
          time: '2026-12-10T16:29:30.000Z',
          source: 'calculated',
          sourceName: quote.sourceName,
          referenceOnly: true,
          fallback: true,
        },
        qdii: {
          benchmark: 'sp500',
          shareCurrency: 'CNY',
          benchmarkTimeZone: 'America/New_York',
          benchmarkMarketStatus: 'trading',
          shanghaiDate: '2026-12-11',
          benchmarkTradeDate: '2026-12-10',
          valuationNavDate: '2026-12-10',
          expectedBaseNavDate: '2026-12-09',
          observedAt: asOf,
          fx: quote.fx,
        },
      },
    ],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([undefined, ''])(
  'returns the production default with QDII_VALUATION_URL=%s',
  async (url) => {
    const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      expect(new URL(String(input)).hostname).toBe('api.fund.eastmoney.com');
      return navResponse();
    });
    const response = await configuredApp(url).request(path);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      items: [
        {
          code: '017641',
          status: 'unavailable',
          estimate: null,
          latestNav,
          unavailableReason: 'valuation_source_unconfigured',
        },
      ],
    });
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

it.each([
  'http://quotes.example.invalid/valuation',
  '/valuation',
  'https://user:password@quotes.example.invalid/valuation',
  `${endpoint}?url=https://other.example.invalid`,
  `${endpoint}#fragment`,
])('rejects an invalid endpoint at startup (%s)', (url) => {
  expect(() => configuredApp(url)).toThrow('QDII_VALUATION_URL');
});

it('reads complete quote evidence through the configured HTTP adapter', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.fund.eastmoney.com') return navResponse();
    expect(`${url.origin}${url.pathname}`).toBe(endpoint);
    return Response.json(quote);
  });
  await expectValuation(
    await configuredApp(endpoint).request(`${path}&url=https://other.example.invalid/`),
  );
});

it('passes the configured request through the HTTP fetcher to a loopback fixture', async () => {
  const requests: { method: string | undefined; url: string | undefined }[] = [];
  const fixture = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(quote));
  });
  try {
    fixture.listen(0, '127.0.0.1');
    await once(fixture, 'listening');
    const address = fixture.address();
    if (typeof address !== 'object' || !address) throw new Error('fixture address not available');
    const fetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.fund.eastmoney.com') return navResponse();
      expect(`${url.origin}${url.pathname}`).toBe(endpoint);
      // Forward only the fixture destination. The production fetcher handles the real HTTP response.
      return fetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
    });
    const response = await configuredApp(endpoint).request(
      `${path}&url=https://other.example.invalid/`,
    );
    await expectValuation(response);
    expect(requests).toEqual([
      {
        method: 'GET',
        url: '/fund-valuation?code=017641&tradeDate=2026-12-10&asOf=2026-12-10T16%3A30%3A00.000Z',
      },
    ]);
  } finally {
    if (fixture.listening) {
      const closed = once(fixture, 'close');
      fixture.close();
      fixture.closeAllConnections();
      await closed;
    }
  }
});

it.each([
  ['valuation_quote_missing', () => Response.json(null)],
  ['valuation_quote_invalid', () => Response.json({ ...quote, currency: 'USD' })],
  ['fx_evidence_missing', () => Response.json({ ...quote, fx: null })],
  ['valuation_source_error', () => new Response(' '.repeat(16 * 1024 + 1))],
  ['valuation_source_error', () => new Response('malformed')],
  ['valuation_source_error', () => Response.redirect('https://other.example.invalid/')],
] as const)('rejects unsuitable HTTP responses with %s (%#)', async (reason, response) => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.fund.eastmoney.com') return navResponse();
    expect(`${url.origin}${url.pathname}`).toBe(endpoint);
    expect(init?.redirect).toBe('manual');
    return response();
  });
  const result = await configuredApp(endpoint).request(path);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    items: [
      {
        status: 'unavailable',
        estimate: null,
        latestNav,
        unavailableReason: reason,
      },
    ],
  });
});

it('aborts the configured HTTP fetch after the quote deadline', async () => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (new URL(String(input)).hostname === 'api.fund.eastmoney.com') return navResponse();
    signal = init?.signal ?? undefined;
    return new Response(new ReadableStream());
  });
  const result = configuredApp(endpoint).request(path);
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(signal?.aborted).toBe(true);
  expect(await (await result).json()).toMatchObject({
    items: [
      {
        status: 'unavailable',
        estimate: null,
        latestNav,
        unavailableReason: 'valuation_source_timeout',
      },
    ],
  });
  expect(transport).toHaveBeenCalledTimes(2);
});
