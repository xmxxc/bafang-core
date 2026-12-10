import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIndexService } from '../../src/market/indices';
import { createNavService } from '../../src/market/nav';
import { UpstreamError } from '../../src/market/upstream';
import { createWatchlistQuoteLoader } from '../../src/platform/watchlist-quotes';
import { ChineseTradingCalendar, HongKongTradingCalendar } from '../../src/trading-calendar';
import { eastmoneySamples, quoteSamples, RecordedUpstream } from '../support/recorded-upstream';

describe('watchlist quote loading', () => {
  const clock = { now: () => new Date('2026-11-06T13:00:00Z') };

  afterEach(() => vi.useRealTimers());

  it('uses source dates and times and isolates an individual failed quote', async () => {
    const upstream = new RecordedUpstream((url) => {
      if (url.searchParams.get('fundCode') === '999998') {
        return new UpstreamError('timeout', 'recorded timeout');
      }
      return url.hostname === 'api.fund.eastmoney.com' ? eastmoneySamples(url) : quoteSamples(url);
    });
    const calendar = new ChineseTradingCalendar();
    const nav = createNavService({ upstream, clock, calendar });
    const indices = createIndexService({
      upstream,
      clock,
      calendar,
      hkCalendar: new HongKongTradingCalendar(),
    });
    const load = createWatchlistQuoteLoader({ nav, indices, clock });
    expect(
      await load([
        { kind: 'fund', code: '110020' },
        { kind: 'fund', code: '999998' },
        { kind: 'index', code: '000001.SH' },
        { kind: 'index', code: '399006.SZ' },
      ]),
    ).toEqual(
      new Map([
        ['110020', { price: { value: 16804n, scale: 4 }, at: '2026-11-06' }],
        ['000001.SH', { price: { value: 364918n, scale: 2 }, at: '2026-11-06T08:14:01.000Z' }],
        ['399006.SZ', { price: { value: 246523n, scale: 2 }, at: '2026-11-06T08:14:57.000Z' }],
      ]),
    );
  });

  it('bounds parallel NAV requests and returns without starting new requests after its deadline', async () => {
    vi.useFakeTimers();
    const nav = {
      latest: vi.fn(
        () =>
          new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 10000);
          }),
      ),
    };
    const indices = { list: vi.fn(async () => []) };
    const load = createWatchlistQuoteLoader({ nav, indices, clock });
    const quotes = load(
      Array.from({ length: 12 }, (_, i) => ({ kind: 'fund', code: String(i).padStart(6, '0') })),
    );
    expect(nav.latest).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await quotes).toEqual(new Map());
    await vi.runAllTimersAsync();
    expect(nav.latest).toHaveBeenCalledTimes(6);
    expect(indices.list).not.toHaveBeenCalled();
  });

  it('stops queuing requests after an unexpected failure', async () => {
    vi.useFakeTimers();
    const nav = {
      latest: vi.fn(async (code: string) => {
        if (code === '000000') throw new Error('unexpected lookup failure');
        return new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), 25);
        });
      }),
    };
    const indices = { list: vi.fn(async () => []) };
    const load = createWatchlistQuoteLoader({ nav, indices, clock });
    await expect(
      load(
        Array.from({ length: 12 }, (_, i) => ({ kind: 'fund', code: String(i).padStart(6, '0') })),
      ),
    ).rejects.toThrow('unexpected lookup failure');
    await vi.runAllTimersAsync();
    expect(nav.latest).toHaveBeenCalledTimes(6);
  });

  it('omits a quote that would overflow the stored decimal after rounding', async () => {
    const oversized = createWatchlistQuoteLoader({
      nav: {
        latest: async () => ({
          unitNav: '99999999999999999999.99995',
          navDate: '2026-11-06',
          cumulativeNav: null,
          dailyChange: null,
        }),
      },
      indices: { list: async () => [] },
      clock,
    });
    expect(await oversized([{ kind: 'fund', code: '110020' }])).toEqual(new Map());
  });
});
