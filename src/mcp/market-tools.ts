import { z } from 'zod';
import type { Clock } from '../clock';
import type { EstimateService } from '../market/estimates';
import type { FundService } from '../market/funds';
import type { HoldingsService } from '../market/holdings';
import type { IndexService } from '../market/indices';
import type { NavService } from '../market/nav';
import { FundCodeSchema, fundSearchRoute } from '../routes/funds';
import { navHistoryRoute } from '../routes/nav';
import { ToolError } from './results';
import type { ToolRegistry } from './tools';

export interface MarketToolsDeps {
  clock: Clock;
  estimates: EstimateService;
  funds: FundService;
  holdings: HoldingsService;
  indices: IndexService;
  nav: NavService;
}

const codeSchema = z.strictObject({ code: FundCodeSchema });

export function registerMarketTools(
  { read }: ToolRegistry,
  { clock, estimates, funds, holdings, indices, nav }: MarketToolsDeps,
) {
  read(
    'fund_search',
    'Search funds by code, name or pinyin (up to 50 matches).',
    fundSearchRoute.request.query.strict(),
    async ({ q }) => ({ items: (await funds.search(q)).slice(0, 50) }),
    true,
  );
  read(
    'fund_nav',
    'Get the latest published net asset value (NAV) for one fund.',
    codeSchema,
    async ({ code }) => {
      const latest = await nav.latest(code);
      if (!latest) throw new ToolError('fund_not_found', '没有该基金的净值数据');
      return latest;
    },
    true,
  );
  read(
    'fund_nav_history',
    'Get a fund’s published NAV history for one month, three months or one year.',
    codeSchema.extend(navHistoryRoute.request.query.shape),
    async ({ code, range }) => {
      const points = await nav.history(code, range);
      if (points === null) throw new ToolError('fund_not_found', '没有该基金的净值数据');
      return { points };
    },
    true,
  );
  read(
    'fund_estimates',
    'Get current indicative estimates for up to 20 funds, with the mainland China market status in Asia/Shanghai.',
    z.strictObject({ codes: z.array(FundCodeSchema).min(1).max(20) }),
    async ({ codes }) => ({
      ...(await estimates.batch([...new Set(codes)])),
      market: 'cn' as const,
      timeZone: 'Asia/Shanghai' as const,
    }),
    true,
  );
  read(
    'fund_estimates_intraday',
    'Get the available intraday indicative estimate series for one fund.',
    codeSchema,
    ({ code }) => estimates.intraday(code),
    true,
  );
  read(
    'fund_holdings',
    'Get the top holdings from the latest available fund report.',
    codeSchema,
    async ({ code }) => {
      const result = await holdings.get(code);
      if (!result) throw new ToolError('fund_not_found', '没有有效的基金季报');
      return {
        ...result,
        items: result.items.map(({ quote, ...item }) => ({
          ...item,
          quote: quote && {
            price: quote.price,
            prevClose: quote.prevClose,
            change: quote.change,
            changePercent: quote.changePercent,
            tradeDate: quote.tradeDate,
            quoteTime: quote.time.toISOString(),
          },
        })),
      };
    },
    true,
  );
  read(
    'market_indices',
    'Get the supported market indices and their quote status.',
    z.strictObject({}),
    async () => ({ items: await indices.list(), time: clock.now().toISOString() }),
    true,
  );
}
