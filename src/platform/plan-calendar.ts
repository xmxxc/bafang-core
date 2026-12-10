import type { TradingCalendar } from '../trading-calendar';
import type { PlanFrequency } from './plan-schema';

type Schedule = { frequency: PlanFrequency; frequencyDay: number | null };

function utcDate(date: string) {
  return new Date(`${date}T00:00:00Z`);
}

function dateString(date: Date): string | null {
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999 ? date.toISOString().slice(0, 10) : null;
}

function shiftDate(date: string, days: number): string | null {
  const value = utcDate(date);
  value.setUTCDate(value.getUTCDate() + days);
  return dateString(value);
}

function isoWeekday(date: string) {
  return utcDate(date).getUTCDay() || 7;
}

/** Find the first nominal occurrence on or after the inclusive start. */
export function nominalDate(start: string, { frequency, frequencyDay }: Schedule): string | null {
  if (frequency === 'daily') return start;
  const day = frequencyDay!;
  if (frequency === 'weekly') return shiftDate(start, (day - isoWeekday(start) + 7) % 7);

  function clampedDay(month: Date) {
    const last = new Date(month);
    last.setUTCMonth(last.getUTCMonth() + 1, 0);
    month.setUTCDate(Math.min(day, last.getUTCDate()));
    return dateString(month);
  }

  const month = utcDate(start);
  const first = clampedDay(month);
  if (first === null || first >= start) return first;
  month.setUTCMonth(month.getUTCMonth() + 1, 1);
  return clampedDay(month);
}

export function tradingDate(start: string, calendar: TradingCalendar, step: 1 | -1 = 1) {
  let date: string | null = start;
  for (let n = 0; date !== null && n < 366; n++) {
    const candidate = new Date(`${date}T00:00:00+08:00`);
    if (!calendar.hasCoverage?.(candidate)) return null;
    if (calendar.isTradingDay(candidate)) return date;
    date = shiftDate(date, step);
  }
  return null;
}

export function occurrence(cursor: string, schedule: Schedule, calendar: TradingCalendar) {
  const runDate = tradingDate(cursor, calendar);
  if (runDate === null) return null;
  const { frequency } = schedule;
  const period =
    frequency === 'daily'
      ? runDate
      : frequency === 'weekly'
        ? shiftDate(cursor, 1 - isoWeekday(cursor))
        : cursor.slice(0, 7);
  const after = shiftDate(frequency === 'daily' ? runDate : cursor, 1);
  return {
    runDate,
    periodKey: `${frequency}:${period}`,
    nextCursor: after && nominalDate(after, schedule),
  };
}
