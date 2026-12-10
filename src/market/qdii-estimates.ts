import { z } from '@hono/zod-openapi';
import { shanghaiDate, type Clock } from '../clock';
import { divide, formatFixed, parseFixed, subtract } from '../fixed-point';
import type { TradingCalendar } from '../trading-calendar';
import {
  newYorkDate,
  newYorkTime,
  previousUsTradeDate,
  US_OPEN,
  usRegularClose,
} from '../trading-calendar/us-equities';
import { formatNav } from './estimate-sources';
import type { Estimate, EstimateItem } from './estimates';
import type { LatestNav, NavService } from './nav';
import { QdiiMetadataSchema, qdiiMetadata } from './qdii-metadata';
import { fetchWithin, UpstreamError } from './upstream';

const date = z.iso.date();
const timestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => !/\.\d{4}/.test(value) && Number.isFinite(Date.parse(value)));
const decimal = z.string().regex(/^\d{1,12}(?:\.\d{1,12})?$/);
const fxPoint = z.object({ date, rate: decimal, publishedAt: timestamp });
const fxEvidence = z.object({
  pair: z.literal('USD/CNY'),
  source: z.literal('pboc_central_parity'),
  base: fxPoint,
  current: fxPoint,
});
const valuationQuote = z.object({
  code: z.string(),
  benchmark: z.literal('sp500'),
  currency: z.literal('CNY'),
  tradeDate: date,
  navDate: date,
  time: timestamp,
  sourceName: z.string().trim().min(1).max(100),
  value: decimal,
  base: z.object({ date, unitNav: decimal }),
  fx: z.unknown().optional(),
});

/** Trusted server-side adapter for an indicative value of the exact CNY fund share. Null means no quote. */
export type QdiiValuationProvider = (request: {
  code: string;
  tradeDate: string;
  asOf: Date;
  signal: AbortSignal;
}) => Promise<unknown>;

export const QdiiUnavailableReasonSchema = z.enum([
  'fund_metadata_unavailable',
  'market_mapping_unknown',
  'foreign_calendar_uncovered',
  'domestic_calendar_uncovered',
  'valuation_nav_date_unverified',
  'base_nav_date_unverified',
  'foreign_holiday',
  'foreign_pre_market',
  'intraday_series_unsupported',
  'official_nav_missing',
  'official_nav_upstream_error',
  'official_nav_invalid',
  'official_nav_already_published',
  'base_nav_pending',
  'base_nav_mismatch',
  'valuation_source_unconfigured',
  'valuation_quote_missing',
  'valuation_source_timeout',
  'valuation_source_error',
  'valuation_quote_invalid',
  'valuation_quote_time_invalid',
  'fx_evidence_missing',
  'fx_evidence_invalid',
]);
type UnavailableReason = z.infer<typeof QdiiUnavailableReasonSchema>;
export const QdiiEstimateContextSchema = QdiiMetadataSchema.extend({
  shanghaiDate: date,
  benchmarkLocalDate: date.nullable(),
  benchmarkTradeDate: date.nullable(),
  previousBenchmarkTradeDate: date.nullable(),
  benchmarkMarketStatus: z.enum(['unknown', 'holiday', 'pre_market', 'trading', 'closed']),
  domesticTradingDay: z
    .boolean()
    .nullable()
    .describe('A 股在基准当地日期是否开市，覆盖未知时为 null'),
  valuationNavDate: date.nullable().describe('参考估值拟对应的基金净值日；已公布日期见 latestNav'),
  expectedBaseNavDate: date.nullable(),
  observedAt: timestamp.nullable().describe('服务收到估值源响应的时刻，包括空响应'),
  fx: fxEvidence.nullable(),
}).openapi('QdiiEstimateContext', { description: '逐只 QDII 的基准、市场状态、日期和证据' });
type Context = z.infer<typeof QdiiEstimateContextSchema>;

export interface QdiiEstimateDetails {
  qdii: Context;
  latestNav: Pick<LatestNav, 'navDate' | 'unitNav'> | null;
  unavailableReason: UnavailableReason | null;
}

type QuoteResult = { raw: unknown; observedAt: Date } | { reason: UnavailableReason };
const MAX_QUOTE_AGE_MS = 5 * 60_000;
const QUOTE_TIMEOUT_MS = 5_000;

export function createQdiiEstimates(deps: {
  nav: NavService;
  calendar: TradingCalendar;
  clock: Clock;
  qdiiValuationProvider?: QdiiValuationProvider;
}) {
  async function getQuote(code: string, tradeDate: string, asOf: Date): Promise<QuoteResult> {
    const provider = deps.qdiiValuationProvider;
    if (!provider) return { reason: 'valuation_source_unconfigured' };
    try {
      const raw = await fetchWithin(QUOTE_TIMEOUT_MS, (signal) =>
        provider({ code, tradeDate, asOf: new Date(asOf), signal }),
      );
      return { raw, observedAt: deps.clock.now() };
    } catch (error) {
      console.warn(
        '[bafang-core] QDII valuation source failed',
        code,
        error instanceof UpstreamError ? error.kind : 'unknown',
      );
      return {
        reason:
          error instanceof UpstreamError && error.kind === 'timeout'
            ? 'valuation_source_timeout'
            : 'valuation_source_error',
      };
    }
  }

  async function latestOfficial(
    code: string,
    now: Date,
    options?: { fresh: true },
  ): Promise<
    { nav: NonNullable<QdiiEstimateDetails['latestNav']> } | { reason: UnavailableReason }
  > {
    try {
      const nav = await deps.nav.latest(code, now, options);
      if (!nav) return { reason: 'official_nav_missing' };
      const unitNav = decimal.safeParse(nav.unitNav).success ? formatNav(nav.unitNav) : null;
      if (
        !unitNav ||
        !date.safeParse(nav.navDate).success ||
        nav.navDate > shanghaiDate(deps.clock.now())
      ) {
        return { reason: 'official_nav_invalid' };
      }
      return { nav: { navDate: nav.navDate, unitNav } };
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      console.warn('[bafang-core] estimate official NAV unavailable', code, error.kind);
      return { reason: 'official_nav_upstream_error' };
    }
  }

  async function item(
    code: string,
    asOf: Date,
    intraday = false,
  ): Promise<EstimateItem & QdiiEstimateDetails> {
    const qdii = context(code, asOf, deps.calendar);
    const {
      benchmarkTradeDate,
      previousBenchmarkTradeDate,
      benchmarkMarketStatus,
      valuationNavDate,
      expectedBaseNavDate,
    } = qdii;
    let reason: UnavailableReason | null = null;
    if (qdii.mappingStatus === 'unknown') reason = 'market_mapping_unknown';
    else if (benchmarkMarketStatus === 'unknown') reason = 'foreign_calendar_uncovered';
    else if (benchmarkMarketStatus === 'holiday') reason = 'foreign_holiday';
    else if (benchmarkMarketStatus === 'pre_market') reason = 'foreign_pre_market';
    else if (intraday) reason = 'intraday_series_unsupported';
    else if (!previousBenchmarkTradeDate) reason = 'foreign_calendar_uncovered';
    else if (qdii.domesticTradingDay === null) reason = 'domestic_calendar_uncovered';
    else if (!valuationNavDate) reason = 'valuation_nav_date_unverified';
    else if (!expectedBaseNavDate) reason = 'base_nav_date_unverified';

    const quote =
      reason === null && benchmarkTradeDate ? await getQuote(code, benchmarkTradeDate, asOf) : null;
    // Read after the quote, including for a closing point. A newly published NAV must supersede it.
    const official = await latestOfficial(code, asOf, { fresh: true });
    const latestNav = 'nav' in official ? official.nav : null;
    if (quote && 'observedAt' in quote) qdii.observedAt = quote.observedAt.toISOString();
    function result(unavailableReason: UnavailableReason | null, estimate: Estimate | null = null) {
      const status = estimate
        ? 'estimated'
        : unavailableReason === 'foreign_holiday'
          ? 'holiday'
          : unavailableReason === 'foreign_pre_market'
            ? 'pre_market'
            : 'unavailable';
      return { code, status, estimate, latestNav, qdii, unavailableReason } as const;
    }

    if (reason !== null) return result(reason);
    if ('reason' in official) return result(official.reason);
    if (!valuationNavDate || !expectedBaseNavDate || !benchmarkTradeDate || !quote) {
      return result('foreign_calendar_uncovered');
    }
    if (official.nav.navDate >= valuationNavDate) return result('official_nav_already_published');
    if (official.nav.navDate < expectedBaseNavDate) return result('base_nav_pending');
    if (official.nav.navDate !== expectedBaseNavDate) return result('base_nav_mismatch');
    if ('reason' in quote) return result(quote.reason);
    if (quote.raw === null) return result('valuation_quote_missing');

    const parsed = valuationQuote.safeParse(quote.raw);
    if (!parsed.success) return result('valuation_quote_invalid');
    const candidate = parsed.data;
    const value = formatNav(candidate.value);
    if (
      !value ||
      candidate.code !== code ||
      candidate.tradeDate !== benchmarkTradeDate ||
      candidate.navDate !== valuationNavDate
    ) {
      return result('valuation_quote_invalid');
    }
    if (
      candidate.base.date !== expectedBaseNavDate ||
      formatNav(candidate.base.unitNav) !== official.nav.unitNav
    ) {
      return result('base_nav_mismatch');
    }
    const time = new Date(candidate.time);
    if (
      !quoteTimeUsable(time, quote.observedAt, benchmarkTradeDate) ||
      newYorkDate(deps.clock.now()) !== benchmarkTradeDate
    ) {
      return result('valuation_quote_time_invalid');
    }
    if (candidate.fx == null) return result('fx_evidence_missing');
    const fx = fxEvidence.safeParse(candidate.fx);
    if (
      !fx.success ||
      !fxUsable(fx.data.base, expectedBaseNavDate, time) ||
      !fxUsable(fx.data.current, valuationNavDate, time)
    ) {
      return result('fx_evidence_invalid');
    }
    qdii.fx = fx.data;

    const base = parseFixed(official.nav.unitNav, 4)!;
    const change = subtract(parseFixed(value, 4)!, base);
    const ratio = divide(change, base, 8);
    return result(null, {
      value,
      changePercent: Number(formatFixed({ value: ratio.value, scale: 6 })),
      time: time.toISOString(),
      source: 'calculated',
      sourceName: candidate.sourceName,
      fallback: true,
      referenceOnly: true,
    });
  }

  return {
    item,
    async unclassified(code: string, asOf: Date) {
      const official = await latestOfficial(code, asOf);
      return {
        latestNav: 'nav' in official ? official.nav : null,
        unavailableReason: 'fund_metadata_unavailable' as const,
      };
    },
  };
}

function context(code: string, asOf: Date, calendar: TradingCalendar): Context {
  const metadata = qdiiMetadata(code);
  const shanghai = shanghaiDate(asOf);
  const localDate = metadata.mappingStatus === 'verified' ? newYorkDate(asOf) : null;
  const close = localDate ? usRegularClose(localDate) : undefined;
  const tradeDate = close ? localDate : null;
  const previousTradeDate = tradeDate ? previousUsTradeDate(tradeDate) : null;
  const time = newYorkTime(asOf);
  const domesticTradingDay = mainlandTradingDay(localDate, calendar);
  return {
    ...metadata,
    shanghaiDate: shanghai,
    benchmarkLocalDate: localDate,
    benchmarkTradeDate: tradeDate,
    previousBenchmarkTradeDate: previousTradeDate,
    benchmarkMarketStatus:
      close === undefined
        ? 'unknown'
        : close === null
          ? 'holiday'
          : time < US_OPEN
            ? 'pre_market'
            : time >= close
              ? 'closed'
              : 'trading',
    domesticTradingDay,
    valuationNavDate: domesticTradingDay === true ? tradeDate : null,
    expectedBaseNavDate:
      mainlandTradingDay(previousTradeDate, calendar) === true ? previousTradeDate : null,
    observedAt: null,
    fx: null,
  };
}

function mainlandTradingDay(date: string | null, calendar: TradingCalendar): boolean | null {
  if (!date) return null;
  const noon = new Date(`${date}T12:00:00+08:00`);
  return calendar.hasCoverage?.(noon) === true ? calendar.isTradingDay(noon) : null;
}

function quoteTimeUsable(time: Date, observedAt: Date, tradeDate: string): boolean {
  if (time > observedAt || newYorkDate(time) !== tradeDate || newYorkDate(observedAt) !== tradeDate)
    return false;
  const close = usRegularClose(tradeDate);
  const quoteTime = newYorkTime(time);
  if (!close || quoteTime < US_OPEN || quoteTime > close) return false;
  return newYorkTime(observedAt) >= close
    ? quoteTime === close
    : observedAt.getTime() - time.getTime() <= MAX_QUOTE_AGE_MS;
}

function fxUsable(point: z.infer<typeof fxPoint>, expectedDate: string, quoteTime: Date): boolean {
  const publishedAt = new Date(point.publishedAt);
  return (
    point.date === expectedDate &&
    shanghaiDate(publishedAt) === expectedDate &&
    publishedAt <= quoteTime &&
    Number(point.rate) > 0
  );
}
