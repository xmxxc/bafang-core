import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createClient, TimeoutReadError } from '@redis/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createRedisSnapshotStore } from '../../src/market/redis-snapshots';
import { startPublicMarketScheduler } from '../../src/market/public-market';
import { UpstreamError } from '../../src/market/upstream';
import type { MarketIndicesResponse } from '../../src/routes/market-indices';
import { HongKongTradingCalendar } from '../../src/trading-calendar';
import { memoryMarketSnapshots } from '../support/market-snapshots';
import { sample } from '../support/recorded-upstream';
import { redisDelayProxy } from '../support/redis-delay-proxy';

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
const exec = promisify(execFile);
const redisPoll = { timeout: 5_000 };

const hkLine = quotes.split('\n').find((line) => line.startsWith('v_hkHSI='))!;

function hkQuote(time: string) {
  return hkLine.replace(/~2026\/11\/06 \d{2}:\d{2}:\d{2}~/, `~${time}~`);
}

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

  it.each([
    { halfDay: false, before: '08:09', close: '08:10', after: '08:11', auction: '160800' },
    { halfDay: true, before: '04:09', close: '04:10', after: '04:11', auction: '120800' },
  ])('collects again after the Hong Kong close ($halfDay half-day)', async (session) => {
    const instant = (time: string) => new Date(`2026-11-06T${time}:00Z`);
    let now = instant(session.before);
    const store = memoryMarketSnapshots();
    const fetchText = vi.fn(async ({ url }: { url: string }) => {
      if (!url.includes('hkHSI')) throw new UpstreamError('bad_response', 'fixture omitted');
      // The exchange was sampled before close, even though the request finishes after it.
      if (now.getTime() === instant(session.before).getTime()) now = instant(session.close);
      return hkQuote(`20261106${session.auction}`);
    });
    const app = createApp({
      publicMarketStore: store,
      clock: { now: () => now },
      hkTradingCalendar: new HongKongTradingCalendar(
        ['2026-11-09'],
        session.halfDay ? [['2026-11-06', '12:10']] : [],
      ),
      upstream: { fetchText },
    });
    const hkCalls = () => fetchText.mock.calls.filter(([{ url }]) => url.includes('hkHSI'));

    await app.refreshPublicMarket!();
    expect(hkCalls()).toHaveLength(1);
    await app.refreshPublicMarket!();
    expect(hkCalls()).toHaveLength(2);
    const response = await app.request('/v1/market/indices');
    const { items } = (await response.json()) as MarketIndicesResponse;
    expect(items[3]).toMatchObject({ available: true, tradeDate: '2026-11-06' });
    expect(items[3]!.quoteTime).toBe(
      new Date(instant(session.close).getTime() - 120_000).toISOString(),
    );
    now = instant(session.after);
    await app.refreshPublicMarket!();
    now = new Date('2026-11-09T03:00:00Z'); // HK holiday after the Friday close.
    await app.refreshPublicMarket!();
    expect(hkCalls()).toHaveLength(2);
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
  let client: ReturnType<typeof createClient>;
  beforeAll(async () => {
    client = createClient({
      url: redisUrl!,
      socket: { reconnectStrategy: false, connectTimeout: 1000 },
      commandOptions: { timeout: 1000, rejectInFlight: true },
    });
    client.on('error', () => {});
    await client.connect();
    expect(await client.dbSize()).toBe(0);
    writer = createRedisSnapshotStore(redisUrl!);
    other = createRedisSnapshotStore(redisUrl!);
    await vi.waitFor(async () => {
      await Promise.all([writer.read(['index:HSI.HK']), other.read(['index:HSI.HK'])]);
    }, redisPoll);
  }, 10_000);
  afterAll(() => {
    writer?.close();
    other?.close();
    if (client?.isOpen) client.destroy();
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

  it('bounds in-flight commands, fences an expired lease and reads/writes after disconnect', async () => {
    const proxy = await redisDelayProxy(redisUrl!);
    const proxied = createRedisSnapshotStore(proxy.url);
    const snapshot = {
      tradeDate: '2026-11-10',
      quoteTime: '2026-11-10T07:00:00.000Z',
      collectedAt: '2026-11-10T07:00:01.000Z',
      payload: {},
    };
    try {
      expect(await writer.claim(6, 'seed')).toBe(true);
      await writer.publish('seed', [['breadth:sz', snapshot]]);
      await writer.release('seed');
      await proxied.initialConnection;
      expect(await proxied.read(['breadth:sz'])).toMatchObject([{ snapshot }]);
      const held = proxy.holdReplies();
      const claim = expect(proxied.claim(3, 'lost-reply')).rejects.toBeInstanceOf(TimeoutReadError);
      await held; // Redis responded to the claim. The proxy is holding its reply.
      expect(await other.claim(4, 'contender')).toBe(false);
      const read = expect(proxied.read(['breadth:sz'])).rejects.toBeInstanceOf(TimeoutReadError);
      await Promise.all([claim, read]);
      proxy.resumeReplies();

      // Accelerate only this test's lease expiry, without pausing Redis or touching other keys.
      expect(await client.pExpire('bafang:public-market:v1:collector', 1)).toBe(1);
      await vi.waitFor(async () => expect(await other.claim(4, 'contender')).toBe(true), redisPoll);
      await proxied.publish('lost-reply', [['breadth:bj', snapshot]]);
      await proxied.release('lost-reply');
      expect(await other.read(['breadth:bj'])).toEqual([null]);
      expect(await writer.claim(5, 'third')).toBe(false);
      await other.release('contender');

      const reply = proxy.holdReplies();
      const interrupted = proxied.read(['breadth:sz']).catch((error: unknown) => error);
      await reply;
      proxy.cut();
      proxy.resumeReplies();
      expect(await interrupted).toBeInstanceOf(Error);
      await vi.waitFor(
        async () => expect(await proxied.read(['breadth:sz'])).toMatchObject([{ snapshot }]),
        redisPoll,
      );
      expect(await proxied.claim(5, 'reconnected')).toBe(true);
      await proxied.publish('reconnected', [['breadth:bj', snapshot]]);
      await proxied.release('reconnected');
      expect(await other.read(['breadth:bj'])).toMatchObject([{ snapshot }]);
    } finally {
      proxied.close();
      await proxy.close();
    }
  }, 20_000);

  it('starts collection in the first minute once Redis finishes a delayed handshake', async () => {
    const proxy = await redisDelayProxy(redisUrl!);
    const handshake = proxy.holdReplies();
    const store = createRedisSnapshotStore(proxy.url);
    const now = new Date('2026-11-10T06:00:05Z');
    const app = createApp({
      clock: { now: () => now },
      publicMarketStore: store,
      upstream: {
        async fetchText({ url }) {
          if (url.includes('hkHSI')) return hkQuote('20261110140000');
          throw new UpstreamError('bad_response', 'fixture omitted');
        },
      },
    });
    const refresh = vi.fn(app.refreshPublicMarket!);
    const stop = startPublicMarketScheduler(refresh, () => now, store.initialConnection);
    try {
      await handshake;
      expect(refresh).not.toHaveBeenCalled();
      proxy.resumeReplies();
      await vi.waitFor(async () => {
        const response = await app.request('/v1/market/indices');
        const { items } = (await response.json()) as MarketIndicesResponse;
        expect(items[3]).toMatchObject({ available: true, tradeDate: '2026-11-10' });
      }, redisPoll);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      await stop();
      store.close();
      await proxy.close();
    }
  }, 15_000);

  it('rejects a misplaced index and replaces a corrupt future snapshot with the closing quote', async () => {
    const now = new Date('2026-11-11T08:23:00Z');
    const redisKey = 'bafang:public-market:v1:index:HSI.HK';
    const recorded = (tradeDate: string, quoteTime: string, market: string) =>
      JSON.stringify({
        tradeDate,
        quoteTime,
        collectedAt: quoteTime,
        payload: {
          code: 'HSI.HK',
          market,
          marketStatus: 'closed',
          name: '恒生指数',
          available: true,
          point: '20000.00',
          prevClose: '20001.00',
          change: '-1.00',
          changePercent: -0.01,
          source: 'tencent',
          fallback: false,
          tradeDate,
          quoteTime,
        },
      });
    const fetchText = vi.fn(async ({ url }: { url: string }) => {
      if (url.includes('hkHSI')) return hkQuote('20261111160900');
      throw new UpstreamError('bad_response', 'fixture omitted');
    });
    const app = createApp({
      publicMarketStore: writer,
      clock: { now: () => now },
      upstream: { fetchText },
    });
    async function hk() {
      const response = await app.request('/v1/market/indices');
      const { items } = (await response.json()) as MarketIndicesResponse;
      return items[3];
    }
    await client.set(redisKey, recorded('2026-11-11', '2026-11-11T08:10:00Z', 'cn'));
    expect(await hk()).toMatchObject({ market: 'hk', available: false });
    await client.set(redisKey, recorded('2099-11-11', '2099-11-11T08:10:00Z', 'hk'));
    expect(await hk()).toMatchObject({ available: false });
    expect(fetchText).not.toHaveBeenCalled();

    await app.refreshPublicMarket!();
    expect(await hk()).toMatchObject({
      available: true,
      tradeDate: '2026-11-11',
      quoteTime: '2026-11-11T08:09:00.000Z',
    });
  });

  it('uses the current index snapshot as a time floor for both sources', async () => {
    let now = new Date('2026-11-12T02:01:00Z');
    let primaryTime = '100100';
    let otherTime = '100100';
    let backupTime = '1002';
    const backupCalls: string[] = [];
    const recordSuccess = vi.fn();
    const app = createApp({
      publicMarketStore: writer,
      clock: { now: () => now },
      upstream: {
        recordSuccess,
        async fetchText({ url }) {
          const path = new URL(url).pathname;
          if (path.startsWith('/q=sh000001,')) {
            const day = now.toISOString().slice(0, 10).replaceAll('-', '');
            return quotes
              .split('\n')
              .map((line) => {
                const time = line.startsWith('v_sh000001=') ? primaryTime : otherTime;
                return line.replace(
                  /~(?:20261106\d{6}|2026\/11\/06 \d{2}:\d{2}:\d{2})~/,
                  `~${day}${time}~`,
                );
              })
              .join('\n');
          }
          if (path.startsWith('/v6/')) {
            backupCalls.push(path);
            if (path === '/v6/realhead/zs_1A0001/last.js') {
              return 'fixture({"items":{"6":"3000","10":"3001"}})';
            }
            if (path === '/v6/time/zs_1A0001/last.js') {
              return `fixture({"zs_1A0001":{"pre":"3000","date":"20261112","data":"${backupTime},3001"}})`;
            }
          }
          throw new UpstreamError('bad_response', 'fixture omitted');
        },
      },
    });
    async function refreshAndRead() {
      await app.refreshPublicMarket!();
      const response = await app.request('/v1/market/indices');
      const { items } = (await response.json()) as MarketIndicesResponse;
      return items;
    }

    expect((await refreshAndRead())[0]).toMatchObject({
      quoteTime: '2026-11-12T02:01:00.000Z',
      source: 'tencent',
    });
    expect(backupCalls).toEqual([]);

    now = new Date('2026-11-12T02:02:00Z');
    primaryTime = '100000';
    otherTime = '100200';
    const updated = await refreshAndRead();
    expect(updated[0]).toMatchObject({ quoteTime: '2026-11-12T02:02:00.000Z', source: 'ths' });
    expect(backupCalls.splice(0)).toEqual([
      '/v6/realhead/zs_1A0001/last.js',
      '/v6/time/zs_1A0001/last.js',
    ]);

    now = new Date('2026-11-12T02:03:00Z');
    backupTime = '1001';
    otherTime = '100300';
    recordSuccess.mockClear();
    const partial = await refreshAndRead();
    expect(partial[0]).toEqual(updated[0]);
    expect(recordSuccess).not.toHaveBeenCalledWith('ths');
    expect(partial.slice(1).map(({ quoteTime }) => quoteTime)).toEqual(
      Array(3).fill('2026-11-12T02:03:00.000Z'),
    );
    expect(backupCalls.splice(0)).toEqual([
      '/v6/realhead/zs_1A0001/last.js',
      '/v6/time/zs_1A0001/last.js',
    ]);

    now = new Date('2026-11-12T02:04:00Z');
    primaryTime = '100200';
    expect((await refreshAndRead())[0]).toMatchObject({
      quoteTime: '2026-11-12T02:02:00.000Z',
      source: 'tencent',
    });
    expect(backupCalls).toEqual([]);

    now = new Date('2026-11-13T02:00:00Z');
    const invalidQuoteTime = '2026-11-13T01:59:00.000Z';
    const tradeDate = '2026-11-13';
    await client.set(
      'bafang:public-market:v1:index:399001.SZ',
      JSON.stringify({
        tradeDate,
        quoteTime: invalidQuoteTime,
        collectedAt: invalidQuoteTime,
        payload: { ...partial[1], tradeDate, quoteTime: invalidQuoteTime, available: false },
      }),
    );
    primaryTime = otherTime = '093100';
    expect((await refreshAndRead()).slice(0, 2)).toMatchObject(
      Array(2).fill({ quoteTime: '2026-11-13T01:31:00.000Z', source: 'tencent' }),
    );
    expect(backupCalls).toEqual([]);
  });

  it('probes the configured URL with the core image entry command and fails on a stalled handshake', async () => {
    const proxy = await redisDelayProxy(redisUrl!);
    const probe = (url: string) =>
      exec(process.execPath, ['--import', 'tsx', 'src/market/redis-probe.ts'], {
        env: { ...process.env, MARKET_REDIS_URL: url },
        // Allow for tsx startup under parallel CI. The probe enforces its own Redis deadline.
        timeout: 20_000,
        killSignal: 'SIGKILL',
      });
    try {
      let handshakeReceived = false;
      void proxy.holdReplies().then(() => {
        handshakeReceived = true;
      });
      await Promise.all([
        probe(redisUrl!),
        expect(probe(proxy.url)).rejects.toMatchObject({
          code: 1,
          killed: false,
          signal: null,
          stderr: '',
        }),
      ]);
      await vi.waitFor(() => expect(handshakeReceived).toBe(true), redisPoll);
    } finally {
      await proxy.close();
    }
  }, 30_000);
});
