import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { shanghaiDate, shanghaiMinutesOfDay, type Clock } from '../clock';
import type { Db } from '../db';
import { positions } from '../db/schema';
import { parseFixed } from '../fixed-point';
import type { LatestNav, NavPoint, NavService } from '../market/nav';
import { UpstreamError } from '../market/upstream';
import { DEFAULT_SETTLEMENT_RUN_MINUTES, formatSettlementRound } from '../positions/settlement';
import type { TradeView } from '../positions/trades';
import type { TradingCalendar } from '../trading-calendar';

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDate = z.iso.date();
type SettlementState =
  | 'confirmed'
  | 'waiting_settlement_date'
  | 'waiting_switch_proceeds'
  | 'waiting_nav'
  | 'awaiting_confirmation'
  | 'unknown';

function checkpoint(date: string, minutes: number | undefined) {
  return minutes === undefined ? null : `${date}T${formatSettlementRound(minutes)}:00+08:00`;
}

function nextCheckpoint(
  firstDate: string,
  today: string,
  minutes: number,
  rounds: readonly number[],
  calendar: TradingCalendar,
) {
  if (rounds.length === 0) return null;
  const midnight = Date.parse(`${firstDate}T00:00:00+08:00`);
  for (let i = 0; i < 366; i++) {
    const day = new Date(midnight + i * DAY_MS);
    const date = shanghaiDate(day);
    if (date.length !== 10) break;
    if (!calendar.isTradingDay(day)) continue;
    const round = date === today ? rounds.find((value) => value > minutes) : rounds[0];
    if (round !== undefined) return checkpoint(date, round);
  }
  return null;
}

function oncePerFund<T>(load: (code: string) => Promise<T>) {
  const reads = new Map<string, Promise<T>>();
  return (code: string) => {
    const existing = reads.get(code);
    if (existing) return existing;
    const read = load(code);
    reads.set(code, read);
    return read;
  };
}

function navIsUsable(unitNav: string) {
  const nav = parseFixed(unitNav, 4, { round: true });
  return nav !== null && nav.value > 0n;
}

async function observeNav(
  date: string,
  latest: Promise<LatestNav | null>,
  history: () => Promise<NavPoint[] | null>,
): Promise<SettlementState> {
  try {
    const point = await latest;
    if (!point) return 'waiting_nav';
    if (!isoDate.safeParse(point.navDate).success || !navIsUsable(point.unitNav)) return 'unknown';
    if (point.navDate < date) return 'waiting_nav';
    if (point.navDate === date) return 'awaiting_confirmation';
    const exact = (await history())?.find((row) => row.date === date);
    return exact && navIsUsable(exact.unitNav) ? 'awaiting_confirmation' : 'unknown';
  } catch (error) {
    if (error instanceof UpstreamError) return 'unknown';
    throw error;
  }
}

export function createTradeReconciliation({
  db,
  clock,
  calendar,
  nav,
  settlementRunMinutes = DEFAULT_SETTLEMENT_RUN_MINUTES,
}: {
  db: Db;
  clock: Clock;
  calendar: TradingCalendar;
  nav: NavService;
  settlementRunMinutes?: readonly number[];
}) {
  const rounds = [...settlementRunMinutes].sort((a, b) => a - b);
  return async (items: TradeView[], userId: string, targetFundCode?: string) => {
    const now = clock.now();
    const today = shanghaiDate(now);
    const minutes = shanghaiMinutesOfDay(now);
    const currentRound = calendar.isTradingDay(now)
      ? rounds.filter((round) => round <= minutes).at(-1)
      : undefined;
    const latest = oncePerFund((code) => nav.latest(code, now));
    const history = oncePerFund((code) => nav.history(code, '1m', now));

    const due = items.filter(
      (trade) =>
        trade.status === 'pending' &&
        trade.settlementDate <= today &&
        !(trade.type === 'switch_in' && trade.amount === null),
    );
    const ids = new Set<string>();
    for (const { type, positionId } of due) {
      if (positionId && (type !== 'switch_in' || !targetFundCode)) ids.add(positionId);
    }
    const fundRows =
      ids.size === 0
        ? []
        : await db
            .select({ id: positions.id, fundCode: positions.fundCode })
            .from(positions)
            .where(and(eq(positions.userId, userId), inArray(positions.id, [...ids])));
    const fundByPosition = new Map(fundRows.map(({ id, fundCode }) => [id, fundCode]));

    return {
      settlementSchedule: {
        timeZone: 'Asia/Shanghai',
        observedAt: now.toISOString(),
        rounds: rounds.map(formatSettlementRound),
      },
      items: await Promise.all(
        items.map(async (trade) => {
          const due = trade.settlementDate <= today;
          const pending = trade.status === 'pending';
          const fundCode =
            (trade.type === 'switch_in' ? targetFundCode : undefined) ??
            fundByPosition.get(trade.positionId ?? '');
          let state: SettlementState = 'confirmed';
          if (pending) {
            if (!due) state = 'waiting_settlement_date';
            else if (trade.type === 'switch_in' && trade.amount === null)
              state = 'waiting_switch_proceeds';
            else
              state = fundCode
                ? await observeNav(trade.applicationDate, latest(fundCode), () => history(fundCode))
                : 'unknown';
          }
          return {
            ...trade,
            settlement: {
              state,
              navDate: trade.applicationDate,
              currentCheckpoint: pending && due ? checkpoint(today, currentRound) : null,
              nextCheckpoint: pending
                ? nextCheckpoint(
                    due ? today : trade.settlementDate,
                    today,
                    minutes,
                    rounds,
                    calendar,
                  )
                : null,
            },
          };
        }),
      ),
    };
  };
}
