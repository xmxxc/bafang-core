import { z } from '@hono/zod-openapi';
import { NEW_YORK } from '../trading-calendar/us-equities';

export const QdiiMetadataSchema = z.object({
  mappingStatus: z.enum(['verified', 'unknown']),
  benchmark: z.enum(['sp500']).nullable(),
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
    benchmarkMarket: 'us_equities',
    benchmarkTimeZone: NEW_YORK,
    shareCurrency: 'CNY',
  };
}
