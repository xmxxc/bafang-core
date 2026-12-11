import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  MarketBreadthSchema,
  MarketIndustryFundFlowSchema,
  MarketLeadersSchema,
} from '../routes/market-board';
import { MarketIndexSchema } from '../routes/market-indices';
import {
  createMarketBoardCollector,
  INDUSTRY_KEYS,
  STOCK_KEYS,
  type BoardScope,
  type LeaderType,
} from './board';
import {
  collectMarketIndices,
  INDICES,
  indexCollectionSession,
  statusOf,
  toItem,
  type IndexMarket,
  type IndexServiceDeps,
} from './indices';
import {
  emptySnapshotReader,
  type Snapshot,
  type SnapshotEntry,
  type SnapshotKey,
  type SnapshotReader,
  type SnapshotStore,
} from './snapshot-store';
import { UpstreamError, type UpstreamFetcher } from './upstream';

const MINUTE_MS = 60_000;
const INDEX_KEYS = INDICES.map(({ code }): SnapshotKey => `index:${code}`);
const ALL_KEYS = [...STOCK_KEYS, ...INDUSTRY_KEYS, ...INDEX_KEYS];
const markets = ['cn', 'hk'] as const;
const AvailableIndexSchema = MarketIndexSchema.extend({
  available: MarketIndexSchema.shape.available.refine((available) => available),
  point: MarketIndexSchema.shape.point.unwrap(),
  prevClose: MarketIndexSchema.shape.prevClose.unwrap(),
  change: MarketIndexSchema.shape.change.unwrap(),
  changePercent: MarketIndexSchema.shape.changePercent.unwrap(),
  tradeDate: MarketIndexSchema.shape.tradeDate.unwrap(),
  quoteTime: MarketIndexSchema.shape.quoteTime.unwrap(),
  source: MarketIndexSchema.shape.source.unwrap(),
});

function validPayload(key: SnapshotKey, snapshot: Snapshot | null) {
  if (!snapshot) return null;
  const data = snapshot.payload;
  const matches = (value: { tradeDate: string | null; quoteTime: string | null }) =>
    value.tradeDate === snapshot.tradeDate && value.quoteTime === snapshot.quoteTime;
  if (key.startsWith('index:')) {
    const item = AvailableIndexSchema.safeParse(data).data;
    return item && matches(item) && key === `index:${item.code}` ? item : null;
  }
  if (key.startsWith('breadth:')) {
    const breadth = MarketBreadthSchema.safeParse(data).data;
    return breadth &&
      matches(breadth) &&
      key === `breadth:${breadth.scope}` &&
      breadth.total > 0 &&
      breadth.total === breadth.up + breadth.down + breadth.flat
      ? breadth
      : null;
  }
  if (key.startsWith('leaders:')) {
    const leaders = MarketLeadersSchema.safeParse(data).data;
    return leaders && matches(leaders) && key === `leaders:${leaders.type}` ? leaders : null;
  }
  const flow = MarketIndustryFundFlowSchema.safeParse(data).data;
  return flow && matches(flow) ? flow : null;
}

export function createPublicMarketReader(
  deps: IndexServiceDeps,
  store: SnapshotReader = emptySnapshotReader,
) {
  async function board<T extends { time: string; tradeDate: string; quoteTime: string | null }>(
    key: (typeof STOCK_KEYS)[number] | (typeof INDUSTRY_KEYS)[number],
    schema: z.ZodType<T>,
  ): Promise<T> {
    const [snapshot] = await store.read([key]).catch(() => []);
    const payload = schema.safeParse(snapshot?.payload).data;
    if (
      !snapshot ||
      !payload ||
      payload.tradeDate !== snapshot.tradeDate ||
      payload.quoteTime !== snapshot.quoteTime
    ) {
      throw new UpstreamError('bad_response', 'market snapshot unavailable');
    }
    return { ...payload, time: deps.clock.now().toISOString() };
  }

  return {
    async indexItems(now: Date) {
      // Keep the four-item response even during a Redis outage or the first deployment.
      const snapshots = await store.read(INDEX_KEYS).catch(() => []);
      return INDICES.map((index, i) => {
        const payload = validPayload(INDEX_KEYS[i]!, snapshots[i] ?? null);
        if (payload && 'available' in payload && payload.market === index.market) {
          return { ...payload, marketStatus: statusOf(index.market, now, deps) };
        }
        return toItem(index, { quote: null, source: null, fallback: true }, now, deps);
      });
    },
    breadth: (scope: BoardScope) => board(`breadth:${scope}`, MarketBreadthSchema),
    leaders: (type: LeaderType) => board(`leaders:${type}`, MarketLeadersSchema),
    industryFundFlow: () => board('industry-fund-flow', MarketIndustryFundFlowSchema),
  };
}

export function createPublicMarketCollector(
  deps: IndexServiceDeps,
  boardUpstream: UpstreamFetcher,
  store: SnapshotStore,
) {
  const board = createMarketBoardCollector(boardUpstream, deps.clock);

  return async function refresh() {
    const now = deps.clock.now();
    const sessions = new Map(
      markets.map((market) => [market, indexCollectionSession(market, now, deps)]),
    );
    const snapshots = await store.read(ALL_KEYS);
    const cached = new Map(ALL_KEYS.map((key, i) => [key, snapshots[i] ?? null]));
    function due(key: SnapshotKey, market: IndexMarket) {
      const session = sessions.get(market);
      if (!session) return false;
      if (session.live) return true;
      const snapshot = cached.get(key) ?? null;
      if (!snapshot || !validPayload(key, snapshot)) return true;
      if (!session.closing) return false;
      if (
        snapshot.tradeDate !== session.tradeDate ||
        Date.parse(snapshot.collectedAt) < session.closeAt
      ) {
        return true;
      }
      // The Hong Kong closing auction ends at a random time in its last two minutes.
      const finalQuoteAt = session.closeAt - (market === 'hk' ? 2 * MINUTE_MS : 0);
      const times = snapshot.exchangeTimes ?? [snapshot.quoteTime];
      return times.some((time) => time !== null && Date.parse(time) < finalQuoteAt);
    }

    const cnDate = sessions.get('cn')?.tradeDate;
    const selectedIndices = INDICES.filter((index, i) => due(INDEX_KEYS[i]!, index.market));
    const jobs: { name: string; collect(): Promise<SnapshotEntry[]> }[] = [];
    const stockKeys = STOCK_KEYS.filter((key) => due(key, 'cn'));
    const industryKeys: SnapshotKey[] = INDUSTRY_KEYS.filter((key) => due(key, 'cn'));
    if (cnDate && stockKeys.length > 0) {
      jobs.push({ name: 'stocks', collect: () => board.stocks(cnDate, stockKeys) });
    }
    if (cnDate && industryKeys.length > 0) {
      jobs.push({
        name: 'industries',
        collect: async () =>
          (await board.industries(cnDate)).filter(([key]) => industryKeys.includes(key)),
      });
    }
    if (selectedIndices.length > 0) {
      const dates = new Map<IndexMarket, string>();
      for (const market of markets) {
        const session = sessions.get(market);
        if (session) dates.set(market, session.tradeDate);
      }
      jobs.push({
        name: 'indices',
        collect: () => collectMarketIndices(selectedIndices, dates, now, deps),
      });
    }
    if (jobs.length === 0) return;

    const token = randomUUID();
    if (!(await store.claim(Math.floor(now.getTime() / MINUTE_MS), token))) return;
    try {
      await Promise.all(
        jobs.map(async ({ name, collect }) => {
          try {
            await store.publish(token, await collect());
          } catch {
            console.warn(`[bafang-core] market snapshot refresh failed (${name})`);
          }
        }),
      );
    } finally {
      await store.release(token);
    }
  };
}

export function startPublicMarketScheduler(refresh: () => Promise<void>, now: () => Date) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void>;
  function tick() {
    running = refresh()
      .catch(() => console.warn('[bafang-core] market snapshot store unavailable'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, MINUTE_MS - (now().getTime() % MINUTE_MS));
      });
  }
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
