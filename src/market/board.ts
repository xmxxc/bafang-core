import type { Clock } from '../clock';
import {
  EXCHANGES,
  type BoardSnapshot,
  type Exchange,
  type FlowItem,
  type StockItem,
  type StockQuote,
} from './board-data';
import { fetchEastmoneyIndustryBoards } from './eastmoney-board';
import { fetchSinaStockRoster, fetchTencentStockBoard } from './tencent-board';
import { withDeadline, type UpstreamFetcher } from './upstream';
import type { Snapshot, SnapshotEntry } from './snapshot-store';

export type BoardScope = 'all' | Exchange;
export type LeaderType = 'industry' | 'stock';

export const STOCK_KEYS = [
  'breadth:all',
  'breadth:sh',
  'breadth:sz',
  'breadth:bj',
  'leaders:stock',
] as const;
export const INDUSTRY_KEYS = ['leaders:industry', 'industry-fund-flow'] as const;

function joinStocks(snapshots: BoardSnapshot<StockQuote>[]): BoardSnapshot<StockQuote> {
  return {
    rows: snapshots.flatMap((snapshot) => snapshot.rows),
    excluded: snapshots.reduce((sum, snapshot) => sum + snapshot.excluded, 0),
    quoteTime: snapshots.reduce<number | null>((latest, snapshot) => {
      if (snapshot.quoteTime === null) return latest;
      return latest === null ? snapshot.quoteTime : Math.max(latest, snapshot.quoteTime);
    }, null),
  };
}

function top<T extends { code: string }>(rows: T[], value: (row: T) => number, direction: 1 | -1) {
  return rows
    .filter((row) => value(row) * direction > 0)
    .sort((a, b) => (value(b) - value(a)) * direction || a.code.localeCompare(b.code))
    .slice(0, 3);
}

function priceLeaders<T extends { code: string; changePercent: number }>(rows: T[]) {
  const change = (row: T) => row.changePercent;
  return { gainers: top(rows, change, 1), losers: top(rows, change, -1) };
}

export function createMarketBoardCollector(upstream: UpstreamFetcher, clock: Clock) {
  let roster:
    { tradeDate: string; symbols: Awaited<ReturnType<typeof fetchSinaStockRoster>> } | undefined;

  function snapshot<T>(tradeDate: string, data: BoardSnapshot<T>, payload: object): Snapshot {
    const quoteTime = data.quoteTime === null ? null : new Date(data.quoteTime).toISOString();
    const time = clock.now().toISOString();
    return {
      tradeDate,
      quoteTime,
      collectedAt: time,
      payload: { ...payload, tradeDate, quoteTime, time, excluded: data.excluded },
    };
  }

  function breadth(scope: BoardScope, data: BoardSnapshot<StockQuote>) {
    let up = 0;
    let down = 0;
    for (const { direction } of data.rows) {
      if (direction > 0) up++;
      if (direction < 0) down++;
    }
    const total = data.rows.length;
    return { scope, up, down, flat: total - up - down, total, source: 'tencent' };
  }

  return {
    async stocks(
      tradeDate: string,
      keys: readonly (typeof STOCK_KEYS)[number][],
    ): Promise<SnapshotEntry[]> {
      const feed = withDeadline(upstream, 25_000);
      if (roster?.tradeDate !== tradeDate) {
        roster = { tradeDate, symbols: await fetchSinaStockRoster(feed) };
      }
      const { symbols } = roster;
      const aggregate = keys.includes('breadth:all') || keys.includes('leaders:stock');
      const exchanges = EXCHANGES.filter(
        (exchange) => aggregate || keys.includes(`breadth:${exchange}`),
      );
      const results = await Promise.allSettled(
        exchanges.map((exchange) =>
          fetchTencentStockBoard(feed, exchange, symbols[exchange], tradeDate, clock),
        ),
      );
      const entries: SnapshotEntry[] = [];
      const markets: BoardSnapshot<StockQuote>[] = [];
      results.forEach((result, i) => {
        if (result.status !== 'fulfilled') return;
        const exchange = exchanges[i]!;
        markets.push(result.value);
        entries.push([
          `breadth:${exchange}`,
          snapshot(tradeDate, result.value, breadth(exchange, result.value)),
        ]);
      });
      if (markets.length === EXCHANGES.length) {
        const all = joinStocks(markets);
        const { gainers, losers } = priceLeaders(all.rows);
        const toItem = ({ code, name, exchange, changePercent }: StockQuote): StockItem => ({
          code,
          name,
          exchange,
          changePercent,
        });
        const exchangeTimes = markets.map(({ quoteTime }) => new Date(quoteTime!).toISOString());
        entries.push(
          ['breadth:all', { ...snapshot(tradeDate, all, breadth('all', all)), exchangeTimes }],
          [
            'leaders:stock',
            {
              ...snapshot(tradeDate, all, {
                type: 'stock',
                source: 'tencent',
                gainers: gainers.map(toItem),
                losers: losers.map(toItem),
              }),
              exchangeTimes,
            },
          ],
        );
      }
      return entries.filter(([key]) => keys.some((wanted) => key === wanted));
    },
    async industries(tradeDate: string): Promise<SnapshotEntry[]> {
      const { industry, flow } = await fetchEastmoneyIndustryBoards(upstream, tradeDate, clock);
      const entries: SnapshotEntry[] = [];
      if (industry.rows.length > 0) {
        entries.push([
          'leaders:industry',
          snapshot(tradeDate, industry, {
            type: 'industry',
            source: 'eastmoney',
            ...priceLeaders(industry.rows),
          }),
        ]);
      }
      if (flow.rows.length > 0) {
        const amount = (row: FlowItem) => row.netInflowYuan;
        entries.push([
          'industry-fund-flow',
          snapshot(tradeDate, flow, {
            source: 'eastmoney',
            inflows: top(flow.rows, amount, 1),
            outflows: top(flow.rows, amount, -1),
          }),
        ]);
      }
      return entries;
    },
  };
}
