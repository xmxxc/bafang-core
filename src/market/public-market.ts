import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { shanghaiDate } from '../clock';
import {
  MarketBreadthSchema,
  MarketIndustryFundFlowSchema,
  MarketLeadersSchema,
} from '../routes/market-board';
import { MarketIndexSchema } from '../routes/market-indices';
import { EXCHANGES } from './board-data';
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
  type IndexCode,
  type IndexMarket,
  type IndexServiceDeps,
} from './indices';
import {
  emptySnapshotReader,
  SnapshotSchema,
  type Snapshot,
  type SnapshotEntry,
  type SnapshotKey,
  type SnapshotReader,
  type SnapshotStore,
} from './snapshot-store';
import { UpstreamError, type UpstreamFetcher } from './upstream';

const MINUTE_MS = 60_000;
const CLOSE_RETRY_MINUTES = 30;
const OFF_HOURS_RETRY_MINUTES = 15;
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

type BoardPayload =
  | z.infer<typeof MarketBreadthSchema>
  | z.infer<typeof MarketLeadersSchema>
  | z.infer<typeof MarketIndustryFundFlowSchema>;
type MarketPayload = BoardPayload | z.infer<typeof AvailableIndexSchema>;

function parsePayload<T extends MarketPayload>(
  key: SnapshotKey,
  value: Snapshot | null,
  schema: z.ZodType<T>,
  now: Date,
): T | null {
  const snapshot = SnapshotSchema.safeParse(value).data;
  if (!snapshot) return null;
  const payload = schema.safeParse(snapshot.payload).data;
  if (
    !payload ||
    payload.tradeDate !== snapshot.tradeDate ||
    payload.quoteTime !== snapshot.quoteTime
  ) {
    return null;
  }
  const collectedAt = Date.parse(snapshot.collectedAt);
  const { exchangeTimes, quoteTime } = snapshot;
  const quotes = [quoteTime, ...(exchangeTimes ?? [])];
  if (
    collectedAt > now.getTime() ||
    snapshot.tradeDate > shanghaiDate(new Date(collectedAt)) ||
    (snapshot.startedAt && Date.parse(snapshot.startedAt) > collectedAt) ||
    (exchangeTimes &&
      (exchangeTimes.length !== EXCHANGES.length ||
        !quoteTime ||
        Math.max(...exchangeTimes.map(Date.parse)) !== Date.parse(quoteTime))) ||
    quotes.some((time) => {
      if (time === null) return false;
      const date = new Date(time);
      return date.getTime() > collectedAt || shanghaiDate(date) !== snapshot.tradeDate;
    })
  ) {
    return null;
  }
  if ('available' in payload) {
    return key === `index:${payload.code}` &&
      INDICES.some((index) => index.code === payload.code && index.market === payload.market)
      ? payload
      : null;
  }
  if ('scope' in payload) {
    return key === `breadth:${payload.scope}` &&
      payload.quoteTime !== null &&
      payload.total > 0 &&
      payload.total === payload.up + payload.down + payload.flat
      ? payload
      : null;
  }
  if ('type' in payload) {
    return key === `leaders:${payload.type}` &&
      (payload.type === 'industry' || payload.quoteTime !== null)
      ? payload
      : null;
  }
  return key === 'industry-fund-flow' ? payload : null;
}

function validPayload(key: SnapshotKey, snapshot: Snapshot | null, now: Date) {
  if (key.startsWith('index:')) return parsePayload(key, snapshot, AvailableIndexSchema, now);
  if (key.startsWith('breadth:')) return parsePayload(key, snapshot, MarketBreadthSchema, now);
  if (key.startsWith('leaders:')) return parsePayload(key, snapshot, MarketLeadersSchema, now);
  return parsePayload(key, snapshot, MarketIndustryFundFlowSchema, now);
}

export function createPublicMarketReader(
  deps: IndexServiceDeps,
  store: SnapshotReader = emptySnapshotReader,
) {
  async function board<T extends BoardPayload>(
    key: (typeof STOCK_KEYS)[number] | (typeof INDUSTRY_KEYS)[number],
    schema: z.ZodType<T>,
  ): Promise<T> {
    const [record] = await store.read([key]).catch(() => []);
    const now = deps.clock.now();
    const payload = parsePayload(key, record?.snapshot ?? null, schema, now);
    if (!payload) {
      throw new UpstreamError('bad_response', 'market snapshot unavailable');
    }
    return { ...payload, time: now.toISOString() };
  }

  return {
    async indexItems(now: Date) {
      // Keep the four-item response even during a Redis outage or the first deployment.
      const snapshots = await store.read(INDEX_KEYS).catch(() => []);
      const readAt = deps.clock.now();
      return INDICES.map((index, i) => {
        const payload = parsePayload(
          INDEX_KEYS[i]!,
          snapshots[i]?.snapshot ?? null,
          AvailableIndexSchema,
          readAt,
        );
        if (payload) {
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
  const lastOffHoursPhase = new Map<IndexMarket, string>();

  return async function refresh() {
    const now = deps.clock.now();
    const nowMs = now.getTime();
    const minute = Math.floor(nowMs / MINUTE_MS);
    const sessions = new Map(
      markets.map((market) => [market, indexCollectionSession(market, now, deps)]),
    );
    const snapshots = await store.read(ALL_KEYS);
    const readAt = deps.clock.now();
    const cached = new Map(
      ALL_KEYS.map((key, i) => {
        const record = snapshots[i];
        const snapshot = record?.snapshot ?? null;
        return [
          key,
          snapshot && validPayload(key, snapshot, readAt)
            ? { snapshot }
            : { snapshot: null, invalidVersion: record?.version },
        ];
      }),
    );
    const offHoursAttempts = new Map<IndexMarket, string>();
    function selectForRefresh(key: SnapshotKey, market: IndexMarket) {
      const session = sessions.get(market);
      if (!session) return false;
      if (session.live) return true;
      const closed = nowMs >= session.closeAt;
      const snapshot = cached.get(key)?.snapshot;
      if (snapshot?.tradeDate === session.tradeDate) {
        const times = snapshot.exchangeTimes ?? (snapshot.quoteTime ? [snapshot.quoteTime] : []);
        const aggregate = key === 'breadth:all' || key === 'leaders:stock';
        // Older snapshots record only completion. For HK, the auction timestamp can
        // precede the close, so it cannot prove when a legacy collection started.
        const finalQuoteAt =
          market === 'hk' && !snapshot.startedAt ? session.closeAt : session.finalQuoteAt;
        if (
          !closed ||
          ((!aggregate || snapshot.exchangeTimes) &&
            Date.parse(snapshot.startedAt ?? snapshot.collectedAt) >= session.closeAt &&
            times.every((time) => Date.parse(time) >= finalQuoteAt))
        ) {
          return false;
        }
      }
      const phase = `${session.tradeDate}:${closed ? 'close' : 'lunch'}`;
      const nearClose = closed && nowMs < session.closeAt + CLOSE_RETRY_MINUTES * MINUTE_MS;
      if (
        !nearClose &&
        lastOffHoursPhase.get(market) === phase &&
        minute % OFF_HOURS_RETRY_MINUTES !== 0
      ) {
        return false;
      }
      offHoursAttempts.set(market, phase);
      return true;
    }

    const cnDate = sessions.get('cn')?.tradeDate;
    const selectedIndices = INDICES.filter((index, i) =>
      selectForRefresh(INDEX_KEYS[i]!, index.market),
    );
    const jobs: { name: string; collect(): Promise<SnapshotEntry[]> }[] = [];
    const stockKeys = STOCK_KEYS.filter((key) => selectForRefresh(key, 'cn'));
    const industryKeys: SnapshotKey[] = INDUSTRY_KEYS.filter((key) => selectForRefresh(key, 'cn'));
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
      const quoteTimeFloors = new Map<IndexCode, number>();
      for (const { code, market } of selectedIndices) {
        const snapshot = cached.get(`index:${code}`)?.snapshot;
        if (snapshot?.quoteTime && snapshot.tradeDate === sessions.get(market)?.tradeDate) {
          quoteTimeFloors.set(code, Date.parse(snapshot.quoteTime));
        }
      }
      jobs.push({
        name: 'indices',
        collect: () => collectMarketIndices(selectedIndices, sessions, now, deps, quoteTimeFloors),
      });
    }
    if (jobs.length === 0) return;

    const token = randomUUID();
    if (!(await store.claim(minute, token))) return;
    for (const [market, phase] of offHoursAttempts) lastOffHoursPhase.set(market, phase);
    try {
      await Promise.all(
        jobs.map(async ({ name, collect }) => {
          try {
            const entries = await collect();
            const completedAt = deps.clock.now();
            const valid: SnapshotEntry[] = [];
            for (const [key, snapshot] of entries) {
              const entry = { ...snapshot, startedAt: now.toISOString() };
              if (validPayload(key, entry, completedAt)) {
                valid.push([key, entry, cached.get(key)?.invalidVersion]);
              }
            }
            await store.publish(token, valid);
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

export function startPublicMarketScheduler(
  refresh: () => Promise<void>,
  now: () => Date,
  initialConnection?: Promise<void>,
) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void>;
  function tick(waitFor?: Promise<void>) {
    running = (waitFor ? waitFor.then(() => (stopped ? undefined : refresh())) : refresh())
      .catch(() => console.warn('[bafang-core] market snapshot store unavailable'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, MINUTE_MS - (now().getTime() % MINUTE_MS));
      });
  }
  tick(initialConnection);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
