import { fixedFromDb } from '../fixed-point';
import type { PositionView } from '../positions/service';
import { summarizePositions } from '../positions/summary';

export function mcpPositionSummary(items: PositionView[], date: string) {
  const summary = summarizePositions(items, date);
  const held = items.filter(({ shares }) => fixedFromDb(shares, 4).value > 0n);
  const heldSummary = held.length === items.length ? summary : summarizePositions(held, date);
  const included = held.filter(({ todayGain }) => todayGain !== null);
  const confirmed = included.filter(({ todayGainStatus }) => todayGainStatus === 'confirmed');
  const completeness =
    held.length === 0
      ? 'not_applicable'
      : included.length === 0
        ? 'unavailable'
        : included.length === held.length
          ? 'complete'
          : 'partial';
  return {
    ...summary,
    timeZone: 'Asia/Shanghai',
    valuationNavDates: [
      ...new Set(
        items.flatMap(({ marketValue, navDate }) =>
          marketValue !== null && navDate !== null ? [navDate] : [],
        ),
      ),
    ].sort(),
    dailyGain: {
      amount: heldSummary.todayGain,
      rate: heldSummary.todayGainRate,
      date: included[0]?.todayGainDate ?? null,
      status: heldSummary.todayGainStatus,
      completeness,
      expectedPositionCount: held.length,
      includedPositionCount: included.length,
      confirmedPositionCount: confirmed.length,
      estimatedPositionCount: included.filter(
        ({ todayGainStatus }) => todayGainStatus === 'estimated',
      ).length,
    },
  };
}
