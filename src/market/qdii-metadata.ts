import { z } from '@hono/zod-openapi';
import { NEW_YORK } from '../trading-calendar/us-equities';

export const QdiiMetadataSchema = z.object({
  mappingStatus: z.enum(['verified', 'unknown']),
  benchmark: z.enum(['sp500']).nullable().describe('用于识别市场和交易时段的单一跟踪标的'),
  performanceBenchmark: z.string().optional().describe('基金管理人披露的业绩比较基准'),
  benchmarkMarket: z.enum(['us_equities']).nullable(),
  benchmarkTimeZone: z.enum([NEW_YORK]).nullable(),
  shareCurrency: z.enum(['CNY']).nullable(),
});
export type QdiiMetadata = z.infer<typeof QdiiMetadataSchema>;

const unknown: QdiiMetadata = {
  mappingStatus: 'unknown',
  benchmark: null,
  benchmarkMarket: null,
  benchmarkTimeZone: null,
  shareCurrency: null,
};

// Fund manager's 017641 profile and prospectus confirm the tracked index, U.S. market and A-share currency.
// https://www.cifm.com/fund/017641/index.html
export const VERIFIED_QDII_CODE = '017641';

export function qdiiMetadata(code: string): QdiiMetadata {
  if (code !== VERIFIED_QDII_CODE) return unknown;
  return {
    mappingStatus: 'verified',
    benchmark: 'sp500',
    performanceBenchmark: '标普500指数收益率（经汇率调整后）×95% + 银行活期存款利率（税后）×5%',
    benchmarkMarket: 'us_equities',
    benchmarkTimeZone: NEW_YORK,
    shareCurrency: 'CNY',
  };
}
