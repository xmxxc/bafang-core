import { expect, it } from 'vitest';
import { previousUsTradeDate, usRegularClose } from '../../src/trading-calendar/us-equities';

it.each([
  '2027-01-01',
  '2027-01-18',
  '2027-02-15',
  '2027-03-26',
  '2027-05-31',
  '2027-06-18',
  '2027-07-05',
  '2027-09-06',
  '2027-11-25',
  '2027-12-24',
  '2028-01-17',
  '2028-02-21',
  '2028-04-14',
  '2028-05-29',
  '2028-06-19',
  '2028-07-04',
  '2028-09-04',
  '2028-11-23',
  '2028-12-25',
])('uses the published NYSE full-day closure on %s', (date) => {
  expect(usRegularClose(date)).toBeNull();
});

it.each(['2027-11-26', '2028-07-03', '2028-11-24'])(
  'closes at 13:00 New York time on %s',
  (date) => {
    expect(usRegularClose(date)).toBe('13:00:00.000');
  },
);

it.each(['2027-07-02', '2027-12-23', '2027-12-31'])(
  'keeps the full regular session on %s',
  (date) => {
    expect(usRegularClose(date)).toBe('16:00:00.000');
  },
);

it('walks year-end, weekend and holiday gaps without crossing into an uncovered year', () => {
  expect(usRegularClose('2028-01-01')).toBeNull();
  expect(usRegularClose('2029-01-01')).toBeUndefined();
  expect(previousUsTradeDate('2027-01-04')).toBe('2026-12-31');
  expect(previousUsTradeDate('2028-01-03')).toBe('2027-12-31');
  expect(previousUsTradeDate('2028-07-05')).toBe('2028-07-03');
  expect(previousUsTradeDate('2026-01-02')).toBeNull();
  expect(previousUsTradeDate('2029-01-02')).toBeNull();
});
