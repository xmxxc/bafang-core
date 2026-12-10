import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { parseSettlementRunMinutes } from '../../src/config';
import { createDb } from '../../src/db';
import type { NavService } from '../../src/market/nav';
import { UpstreamError } from '../../src/market/upstream';
import { createTradeReconciliation } from '../../src/mcp/settlement';
import type { TradeView } from '../../src/positions/trades';
import { ChineseTradingCalendar } from '../../src/trading-calendar';

const pool = new Pool();
const db = createDb(pool);
const fundCode = '000001';
const now = new Date('2026-11-09T14:00:00Z');
const navValues = { unitNav: '2.0000', cumulativeNav: null, dailyChange: null };

afterAll(() => pool.end());

function dueSwitchIn(applicationDate: string): TradeView {
  return {
    id: applicationDate,
    type: 'switch_in',
    status: 'pending',
    settlementDate: '2026-11-09',
    applicationDate,
    submittedDate: applicationDate,
    beforeCutoff: true,
    amount: '10.00',
    positionId: null,
    switchId: 'switch',
    feeRate: '0.000000',
    shares: null,
    confirmedNav: null,
    confirmedShares: null,
    source: 'web',
    provenance: { kind: 'legacy', id: null, name: null },
  };
}

function reconciler(nav: Pick<NavService, 'latest' | 'history'>) {
  return createTradeReconciliation({
    db,
    clock: { now: () => now },
    calendar: new ChineseTradingCalendar(),
    nav: { ...nav, latestBefore: vi.fn() },
    settlementRunMinutes: parseSettlementRunMinutes('23:42,20:32'),
  });
}

describe('MCP trade reconciliation', () => {
  it('shows confirmation pending when latest is empty and recent history has the application date', async () => {
    const date = '2026-11-06';
    const history = vi.fn<NavService['history']>().mockResolvedValue([{ date, ...navValues }]);
    const reconcile = reconciler({ latest: async () => null, history });

    expect(await reconcile([dueSwitchIn(date)], 'qa', fundCode)).toMatchObject({
      settlementSchedule: { timeZone: 'Asia/Shanghai', rounds: ['20:32', '23:42'] },
      items: [
        {
          status: 'pending',
          settlement: {
            state: 'awaiting_confirmation',
            navDate: date,
            currentCheckpoint: '2026-11-09T20:32:00+08:00',
            nextCheckpoint: '2026-11-09T23:42:00+08:00',
          },
        },
      ],
    });
    expect(history.mock.calls).toEqual([[fundCode, '1m', now]]);
  });

  it('shows confirmation pending when only one-year history has the application date', async () => {
    const date = '2026-07-01';
    const anotherDate = '2026-07-02';
    const recentPoint = { date: '2026-11-09', ...navValues };
    const latest = vi.fn<NavService['latest']>().mockResolvedValue({
      navDate: recentPoint.date,
      ...navValues,
    });
    const history = vi.fn<NavService['history']>(async (_code, range) =>
      range === '1y'
        ? [recentPoint, { date: anotherDate, ...navValues }, { date, ...navValues }]
        : [recentPoint],
    );
    const reconcile = reconciler({ latest, history });

    expect(
      await reconcile([dueSwitchIn(date), dueSwitchIn(anotherDate)], 'qa', fundCode),
    ).toMatchObject({
      items: [
        { settlement: { state: 'awaiting_confirmation', navDate: date } },
        { settlement: { state: 'awaiting_confirmation', navDate: anotherDate } },
      ],
    });
    expect(latest.mock.calls).toEqual([[fundCode, now]]);
    expect(history.mock.calls).toEqual([
      [fundCode, '1m', now],
      [fundCode, '1y', now],
    ]);

    await reconcile([dueSwitchIn(date)], 'qa', fundCode);
    expect(latest).toHaveBeenCalledTimes(2);
    expect(history).toHaveBeenCalledTimes(4);
  });

  it.each([
    { navDate: null, state: 'waiting_nav' },
    { navDate: '2026-11-05', state: 'waiting_nav' },
    { navDate: '2026-11-09', state: 'unknown' },
  ])(
    'reports $state when no history matches and the latest date is $navDate',
    async ({ navDate, state }) => {
      const date = '2026-11-06';
      const reconcile = reconciler({
        latest: async () => (navDate ? { navDate, ...navValues } : null),
        history: async () => null,
      });

      expect(await reconcile([dueSwitchIn(date)], 'qa', fundCode)).toMatchObject({
        items: [{ settlement: { state, navDate: date } }],
      });
    },
  );

  it('reports unknown when the historical NAV source fails', async () => {
    const date = '2026-07-01';
    const reconcile = reconciler({
      latest: async () => null,
      history: async (_code, range) => {
        if (range === '1y') throw new UpstreamError('timeout', 'synthetic upstream failure');
        return null;
      },
    });

    expect(await reconcile([dueSwitchIn(date)], 'qa', fundCode)).toMatchObject({
      items: [{ settlement: { state: 'unknown', navDate: date } }],
    });
  });
});
