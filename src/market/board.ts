import { shanghaiDate, shanghaiMinutesOfDay, type Clock } from '../clock';
import type { TradingCalendar } from '../trading-calendar';
import {
  EXCHANGES,
  fetchEastmoneyBoard,
  type BoardSnapshot,
  type Exchange,
  type FlowItem,
  type StockItem,
  type StockQuote,
} from './eastmoney-board';
import { UpstreamError, type UpstreamFetcher } from './upstream';

export type BoardScope = 'all' | Exchange;
export type LeaderType = 'industry' | 'stock';

interface Dependencies {
  upstream: UpstreamFetcher;
  clock: Clock;
  calendar: TradingCalendar;
}

interface Session {
  tradeDate: string;
  until: number;
  ttl: number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const OPEN = 9 * 60 + 30;
const CLOSE = 15 * 60;
const BOUNDARIES = [OPEN, 11 * 60 + 30, 13 * 60, CLOSE, 24 * 60];
const FAILURE_TTL_MS = 10_000;

function sessionOf(now: Date, calendar: TradingCalendar): Session {
  const minute = shanghaiMinutesOfDay(now);
  const today = shanghaiDate(now);
  const tradingDay = calendar.isTradingDay(now);
  const midnight = Date.parse(`${today}T00:00:00+08:00`);
  const until = tradingDay
    ? midnight + BOUNDARIES.find((boundary) => boundary > minute)! * MINUTE_MS
    : midnight + DAY_MS;
  if (tradingDay && minute >= OPEN) {
    return { tradeDate: today, until, ttl: minute < CLOSE ? 30_000 : 5 * MINUTE_MS };
  }
  for (let offset = 1; offset <= 31; offset++) {
    const day = new Date(now.getTime() - offset * DAY_MS);
    if (calendar.isTradingDay(day)) {
      return { tradeDate: shanghaiDate(day), until, ttl: 5 * MINUTE_MS };
    }
  }
  throw new UpstreamError('bad_response', 'market board trading day unavailable');
}

function cached<T>(load: (date: string) => Promise<T>, clock: Clock) {
  let entry: { session: Session; expiresAt: number; promise: Promise<T> } | undefined;
  return (session: Session) => {
    const now = clock.now().getTime();
    if (
      entry &&
      entry.expiresAt > now &&
      entry.session.tradeDate === session.tradeDate &&
      entry.session.until === session.until
    )
      return entry.promise;

    const current = {
      session,
      expiresAt: session.until,
      promise: load(session.tradeDate),
    };
    entry = current;
    // 同一时段的并发请求共用正在抓取的快照。
    void current.promise.then(
      () => {
        current.expiresAt = Math.min(session.until, clock.now().getTime() + session.ttl);
      },
      (error: unknown) => {
        if (error instanceof UpstreamError) {
          current.expiresAt = Math.min(session.until, clock.now().getTime() + FAILURE_TTL_MS);
        } else if (entry === current) {
          entry = undefined;
        }
      },
    );
    return current.promise;
  };
}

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

export function createMarketBoardService({ upstream, clock, calendar }: Dependencies) {
  const stocks = {
    sh: cached((date) => fetchEastmoneyBoard(upstream, 'sh', date, clock), clock),
    sz: cached((date) => fetchEastmoneyBoard(upstream, 'sz', date, clock), clock),
    bj: cached((date) => fetchEastmoneyBoard(upstream, 'bj', date, clock), clock),
  };
  const industries = cached(
    (date) => fetchEastmoneyBoard(upstream, 'industry', date, clock),
    clock,
  );
  const flows = cached((date) => fetchEastmoneyBoard(upstream, 'flow', date, clock), clock);

  async function stockSnapshot(scope: BoardScope, session: Session) {
    if (scope !== 'all') return stocks[scope](session);
    return joinStocks(await Promise.all(EXCHANGES.map((exchange) => stocks[exchange](session))));
  }

  function metadata(session: Session, snapshot: BoardSnapshot<unknown>) {
    const now = clock.now();
    if (now.getTime() >= session.until) {
      throw new UpstreamError('bad_response', 'market board session changed during refresh');
    }
    return {
      source: 'eastmoney' as const,
      tradeDate: session.tradeDate,
      quoteTime: snapshot.quoteTime === null ? null : new Date(snapshot.quoteTime).toISOString(),
      time: now.toISOString(),
      excluded: snapshot.excluded,
    };
  }

  return {
    async breadth(scope: BoardScope) {
      const session = sessionOf(clock.now(), calendar);
      const snapshot = await stockSnapshot(scope, session);
      let up = 0;
      let down = 0;
      for (const { direction } of snapshot.rows) {
        if (direction > 0) up++;
        if (direction < 0) down++;
      }
      const total = snapshot.rows.length;
      return { scope, up, down, flat: total - up - down, total, ...metadata(session, snapshot) };
    },
    async leaders(type: LeaderType) {
      const session = sessionOf(clock.now(), calendar);
      if (type === 'industry') {
        const snapshot = await industries(session);
        return { type, ...priceLeaders(snapshot.rows), ...metadata(session, snapshot) };
      }
      const snapshot = await stockSnapshot('all', session);
      const { gainers, losers } = priceLeaders(snapshot.rows);
      const toItem = ({ code, name, exchange, changePercent }: StockQuote): StockItem => ({
        code,
        name,
        exchange,
        changePercent,
      });
      return {
        type,
        gainers: gainers.map(toItem),
        losers: losers.map(toItem),
        ...metadata(session, snapshot),
      };
    },
    async industryFundFlow() {
      const session = sessionOf(clock.now(), calendar);
      const snapshot = await flows(session);
      const amount = (row: FlowItem) => row.netInflowYuan;
      return {
        inflows: top(snapshot.rows, amount, 1),
        outflows: top(snapshot.rows, amount, -1),
        ...metadata(session, snapshot),
      };
    },
  };
}
