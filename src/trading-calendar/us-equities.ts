// Common NYSE and Nasdaq regular equity sessions. Coverage is explicit by year.
// https://www.nyse.com/trade/hours-calendars
// https://www.nasdaq.com/market-activity/stock-market-holiday-schedule
const schedules = new Map([
  [
    '2026',
    {
      holidays: new Set([
        '01-01',
        '01-19',
        '02-16',
        '04-03',
        '05-25',
        '06-19',
        '07-03',
        '09-07',
        '11-26',
        '12-25',
      ]),
      earlyCloses: new Set(['11-27', '12-24']),
    },
  ],
]);

export const NEW_YORK = 'America/New_York';
export const US_OPEN = '09:30:00.000';

export const newYorkDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: NEW_YORK,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format;

export const newYorkTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: NEW_YORK,
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
}).format;

/** Regular-session close in New York, null for a covered holiday, undefined for unknown coverage. */
export function usRegularClose(date: string): string | null | undefined {
  const schedule = schedules.get(date.slice(0, 4));
  if (!schedule) return undefined;
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const monthDay = date.slice(5);
  if (weekday === 0 || weekday === 6 || schedule.holidays.has(monthDay)) return null;
  return schedule.earlyCloses.has(monthDay) ? '13:00:00.000' : '16:00:00.000';
}

export function previousUsTradeDate(date: string): string | null {
  const start = Date.parse(`${date}T00:00:00Z`);
  for (let offset = 1; offset <= 366; offset++) {
    const day = new Date(start - offset * 86_400_000).toISOString().slice(0, 10);
    const close = usRegularClose(day);
    if (close === undefined) return null;
    if (close) return day;
  }
  return null;
}
