import { createClient } from '@redis/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createRedisSnapshotStore } from '../../src/market/redis-snapshots';
import { startPublicMarketScheduler } from '../../src/market/public-market';
import { UpstreamError } from '../../src/market/upstream';
import type { MarketIndicesResponse } from '../../src/routes/market-indices';
import { HongKongTradingCalendar } from '../../src/trading-calendar';
import { sample } from '../support/recorded-upstream';

const quotes = sample('tencent/indices.txt');
const codes = ['sh000001', 'sz399001', 'sz399006', 'hkHSI'];
const boardPaths = [
  '/breadth',
  '/breadth?scope=sh',
  '/breadth?scope=sz',
  '/breadth?scope=bj',
  '/leaders',
  '/leaders?type=stock',
  '/industry-fund-flow',
];
const redisUrl = process.env.MARKET_TEST_REDIS_URL;

describe('public market HTTP paths', () => {
  it('keeps existing missing-data responses when Redis fails and makes no upstream calls', async () => {
    const fetchText = vi.fn();
    const store = {
      read: vi.fn().mockRejectedValue(new Error('redis unavailable')),
      claim: vi.fn(),
      publish: vi.fn(),
      release: vi.fn(),
    };
    const app = createApp({ publicMarketStore: store, upstream: { fetchText } });
    for (const path of boardPaths) {
      const response = await app.request('/v1/market' + path);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { code: 'upstream_unavailable' } });
    }
    const response = await app.request('/v1/market/indices');
    expect(response.status).toBe(200);
    expect(((await response.json()) as MarketIndicesResponse).items).toMatchObject(
      Array.from({ length: 4 }, () => ({ available: false, point: null, quoteTime: null })),
    );
    expect(fetchText).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
    expect(store.publish).not.toHaveBeenCalled();
  });

  it('runs on process start and on successive wall-clock minute boundaries, then drains', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-06T01:29:55Z'));
      const refresh = vi.fn(async () => undefined);
      const stop = startPublicMarketScheduler(refresh, () => new Date());
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4999);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(refresh).toHaveBeenCalledTimes(3);
      await stop();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(!redisUrl)('public market with a real dedicated Redis', () => {
  let writer: ReturnType<typeof createRedisSnapshotStore>;
  let other: ReturnType<typeof createRedisSnapshotStore>;
  beforeAll(async () => {
    const client = createClient({
      url: redisUrl!,
      socket: { reconnectStrategy: false, connectTimeout: 1000 },
    });
    try {
      await client.connect();
      expect(await client.dbSize()).toBe(0);
    } finally {
      if (client.isOpen) client.destroy();
    }
    writer = createRedisSnapshotStore(redisUrl!);
    other = createRedisSnapshotStore(redisUrl!);
    await vi.waitFor(async () => {
      await Promise.all([writer.read(['index:HSI.HK']), other.read(['index:HSI.HK'])]);
    });
  });
  afterAll(() => {
    writer?.close();
    other?.close();
  });

  it('shares good per-index snapshots, accepts the next minute, and preserves close and failures independently', async () => {
    let now = new Date('2026-11-06T03:28:00Z');
    let quoteAt = '20261106112700';
    let missing: string[] = [];
    let fail = false;
    const requested: string[][] = [];
    const fetchText = vi.fn(async ({ url }: { url: string }) => {
      const path = new URL(url).pathname;
      if (!path.startsWith('/q=')) throw new UpstreamError('bad_response', 'fixture missing');
      const symbols = path.slice(3).split(',');
      if (!codes.includes(symbols[0]!)) throw new UpstreamError('bad_response', 'fixture missing');
      requested.push(symbols);
      if (fail) throw new UpstreamError('timeout', 'fixture outage');
      return quotes
        .split('\n')
        .filter((line) =>
          symbols.some((code) => line.startsWith(`v_${code}=`) && !missing.includes(code)),
        )
        .map((line) =>
          line.replace(/~(?:20261106\d{6}|2026\/11\/06 \d{2}:\d{2}:\d{2})~/, `~${quoteAt}~`),
        )
        .join('\n');
    });
    const appFor = (store: typeof writer) =>
      createApp({
        publicMarketStore: store,
        clock: { now: () => now },
        hkTradingCalendar: new HongKongTradingCalendar(['2026-11-09'], [['2026-11-06', '12:10']]),
        upstream: { fetchText },
      });
    const first = appFor(writer);
    const second = appFor(other);
    const indices = async (app = second) =>
      ((await (await app.request('/v1/market/indices')).json()) as MarketIndicesResponse).items;
    expect((await indices()).every(({ available }: { available: boolean }) => !available)).toBe(
      true,
    );
    expect(fetchText).not.toHaveBeenCalled();

    await Promise.all([first.refreshPublicMarket!(), second.refreshPublicMarket!()]);
    expect(requested).toEqual([codes]);
    const initial = await indices();
    expect(initial.map(({ quoteTime }) => quoteTime)).toEqual(
      Array(4).fill('2026-11-06T03:27:00.000Z'),
    );

    now = new Date('2026-11-06T03:29:00Z');
    quoteAt = '20261106112900';
    missing = ['sz399001'];
    await first.refreshPublicMarket!();
    let items = await indices();
    expect(items[0]!.quoteTime).toBe('2026-11-06T03:29:00.000Z');
    expect(items[1]!).toEqual(initial[1]!);

    now = new Date('2026-11-06T03:30:00Z'); // Shanghai lunch. Hong Kong morning continues.
    quoteAt = '20261106112800'; // an upstream regression
    missing = [];
    await first.refreshPublicMarket!();
    expect(requested.at(-1)).toEqual(['hkHSI']);
    expect((await indices())[3]!).toEqual(items[3]!);

    now = new Date('2026-11-06T04:10:00Z'); // Hong Kong half-day close.
    quoteAt = '20261106121000';
    await first.refreshPublicMarket!();
    items = await indices();
    expect(items[3]!).toMatchObject({
      marketStatus: 'closed',
      quoteTime: '2026-11-06T04:10:00.000Z',
    });

    now = new Date('2026-11-06T05:00:00Z');
    fail = true;
    await second.refreshPublicMarket!();
    expect(requested.at(-1)).toEqual(codes.slice(0, 3));
    expect(await indices()).toEqual(items);

    now = new Date('2026-11-06T07:00:00Z'); // A-share close. All four snapshots stay available.
    fail = false;
    quoteAt = '20261106150000';
    await first.refreshPublicMarket!();
    expect(requested.at(-1)).toEqual(codes.slice(0, 3));
    items = await indices();
    expect(items[0]!).toMatchObject({
      marketStatus: 'closed',
      quoteTime: '2026-11-06T07:00:00.000Z',
    });

    now = new Date('2026-11-09T01:30:00Z'); // A-share open with upstream still serving Friday; Hong Kong holiday.
    await first.refreshPublicMarket!();
    expect(requested.at(-1)).toEqual(codes.slice(0, 3));
    expect((await indices())[0]!).toMatchObject({
      available: true,
      marketStatus: 'trading',
      tradeDate: '2026-11-06',
      quoteTime: items[0]!.quoteTime,
    });
    expect((await indices())[3]!).toMatchObject({
      available: true,
      marketStatus: 'holiday',
      tradeDate: '2026-11-06',
      quoteTime: items[3]!.quoteTime,
    });
  });

  it('keeps an all-market snapshot when one exchange goes backward, even with a newer aggregate time', async () => {
    const tradeDate = '2026-11-10';
    const provisional = '2026-11-10T06:59:00.000Z';
    const close = '2026-11-10T07:00:00.000Z';
    function breadth(up: number, quoteTime: string | null, exchangeTimes?: string[]) {
      return {
        tradeDate,
        quoteTime,
        collectedAt: close,
        exchangeTimes,
        payload: {
          source: 'tencent',
          scope: 'all',
          up,
          down: 2,
          flat: 0,
          total: up + 2,
          excluded: 0,
          tradeDate,
          quoteTime,
          time: close,
        },
      };
    }

    expect(await writer.claim(1, 'first')).toBe(true);
    expect(await other.claim(2, 'other')).toBe(false);
    await writer.publish('first', [
      ['breadth:all', breadth(4, provisional, [provisional, provisional, provisional])],
    ]);
    await writer.release('first');
    expect(await other.claim(1, 'other')).toBe(false);
    expect(await other.claim(2, 'other')).toBe(true);
    await writer.publish('first', [['breadth:all', breadth(9, close)]]);
    await other.publish('other', [
      ['breadth:all', breadth(9, close, [close, '2026-11-10T06:58:00.000Z', close])],
    ]);
    await other.publish('other', [['breadth:all', breadth(9, null)]]);
    await other.release('other');

    const app = createApp({ publicMarketStore: other, clock: { now: () => new Date(close) } });
    const response = await app.request('/v1/market/breadth');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ up: 4, tradeDate, quoteTime: provisional });
  });
});
