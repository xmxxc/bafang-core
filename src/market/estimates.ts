import { shanghaiDate, shanghaiMinutesOfDay, type Clock } from '../clock';
import type { TradingCalendar } from '../trading-calendar';
import {
  fetchSinaEstimates,
  fetchTiantianEstimates,
  type SourceEstimate,
} from './estimate-sources';
import { formatNav } from './estimate-sources';
import type { NavService } from './nav';
import type { FundDetail, FundService } from './funds';
import type { HoldingsService } from './holdings';
import { DailyCache } from './daily-cache';
import { marketStatus, type MarketStatus } from './status';
import { UpstreamError, type UpstreamFetcher } from './upstream';
import {
  createQdiiEstimates,
  type QdiiEstimateDetails,
  type QdiiValuationProvider,
} from './qdii-estimates';
import { VERIFIED_QDII_CODE } from './qdii-metadata';
import {
  createCalculatedEstimates,
  type Calculation,
  type IntradayEstimate,
} from './calculated-estimates';

/** 交易时段内估值的缓存时长（秒级）。 */
const TRADING_TTL_MS = 30_000;
/** 进程内估值缓存的条目上限。 */
const MAX_CACHE_ENTRIES = 5000;
const MARKET_OPEN = '09:30';

export type EstimateSource = 'tiantian' | 'sina' | 'calculated';

export const ESTIMATE_SOURCE_NAMES: Record<EstimateSource, string> = {
  tiantian: '天天基金',
  sina: '新浪财经',
  calculated: '自算',
};

export interface Estimate {
  changePercent: number;
  value: string;
  time: string;
  source: EstimateSource;
  sourceName: string;
  /** 一级来源不可用，或该份额采用独立的参考估值。 */
  fallback: boolean;
  referenceOnly: true;
  calculation?: Calculation;
}

/**
 * 单只基金的估值状态，均为显式枚举：
 * - estimated   有估值（交易时段，或当天收盘后的收盘估值）
 * - unavailable 来源、基准日期或适用日历覆盖无法核实
 * - pre_market  交易日开盘前，不提供估值
 * - holiday     休市（周末或休市日），不提供估值
 */
export type EstimateStatus = 'estimated' | 'unavailable' | 'pre_market' | 'holiday';

export interface EstimateItem extends Partial<QdiiEstimateDetails> {
  code: string;
  status: EstimateStatus;
  estimate: Estimate | null;
}

export interface EstimateBatch {
  marketStatus: MarketStatus;
  time: string;
  items: EstimateItem[];
}
export interface EstimateService {
  /** 批量估值；codes 已去重，顺序即返回顺序。 */
  batch(codes: readonly string[], asOf?: Date): Promise<EstimateBatch>;
  intraday(code: string, asOf?: Date): Promise<IntradayEstimate>;
}

export interface EstimateServiceDeps {
  upstream: UpstreamFetcher;
  clock: Clock;
  calendar: TradingCalendar;
  /** 用来核对估值基准的净值模块；与净值接口共用同一个实例与缓存。 */
  nav: NavService;
  funds: FundService;
  holdings: HoldingsService;
  qdiiValuationProvider?: QdiiValuationProvider;
}

interface CacheEntry {
  estimate: Estimate | null;
  expiresAt: number;
  source: SourceEstimate | null;
}

/**
 * 估值服务：天天基金 → 新浪 → 可信自算三级回退。
 *
 * - 境内盘前和休市只核对基金类别，无需获取报价。
 * - 交易时段（含午休）每只基金的结果缓存 `TRADING_TTL_MS`。
 * - 收盘后拿到的收盘估值（估值时间不早于 15:00）缓存到下一个交易日开盘（按交易日历推算）；
 *   收盘后取不到估值、或只拿到 15:00 前的估值时仍按短缓存处理，之后再试。
 *
 * 基准核对：一条估值只有当它的基准净值就是「估值日期之前最近一期已公布净值」时才采纳，
 * 否则它估的是一个已经结算过的交易日（例如 QDII 净值晚到、来源还在用更早的基准），按无估值处理：
 * 一级过期就回退二级，二级也过期就是 unavailable。核对不了的估值同样不采纳：来源没给出可核对的
 * 基准（见 estimate-sources），或者净值模块给不出期望的基准（净值上游失败且没有缓存、基金没有
 * 净值数据）。净值模块自己的缓存仍可用，所以此前已取到的净值在净值上游故障期间照常用于核对。
 * 基准日期还必须是适用日历的上一个交易日；中间交易日净值尚未公布时不提供估值。
 * 无日期来源须在近 1 月的估值日前净值中唯一匹配上一交易日，且历史必须包含再前一个交易日。
 * 日历年度覆盖未知或基准无法唯一核实时不提供估值。QDII 采用逐只基金的境外基准判定。
 * 缓存保留来源原始基准，命中也重新核对日期与唯一性，防止净值更新后沿用旧估值。
 *
 * 缓存先放在进程内，按基金代码作键、带到期时间，以后换成 Redis 时用同样的键与 TTL 即可。
 */
export function createEstimateService(deps: EstimateServiceDeps): EstimateService {
  const cache = new Map<string, CacheEntry>();
  const calculatedService = createCalculatedEstimates(deps);
  const qdiiEstimates = createQdiiEstimates(deps);
  const fundCache = new DailyCache<FundDetail>();

  async function fundDetail(code: string, asOf: Date): Promise<FundDetail | null> {
    const today = shanghaiDate(asOf);
    const cached = fundCache.get(today, code);
    if (cached) return cached;
    try {
      const fund = await deps.funds.get(code);
      if (!fund || fund.code !== code) return null;
      const type = fund.type?.trim();
      if (fund.category !== 'qdii' && (!type || /^(?:-+|未知(?:类型)?)$/.test(type))) return null;
      fundCache.set(today, code, fund);
      return fund;
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      console.warn('[bafang-core] estimate calendar unavailable', code, error.kind);
      return null;
    }
  }

  async function estimateKind(code: string, asOf: Date): Promise<'qdii' | 'domestic' | 'unknown'> {
    if (code === VERIFIED_QDII_CODE) return 'qdii';
    const fund = await fundDetail(code, asOf);
    if (fund) return fund.category === 'qdii' ? 'qdii' : 'domestic';
    // A verified quote can identify a domestic fund until the next open, even if its price expired.
    const source = cache.get(code)?.source;
    if (source && nextMarketOpen(source.time, deps.calendar) > asOf) {
      const status = marketStatus(asOf, deps.calendar);
      if (status === 'pre_market' || status === 'holiday') return 'domestic';
    }
    return 'unknown';
  }

  async function fundCalendar(code: string, asOf: Date): Promise<TradingCalendar | null> {
    const fund = await fundDetail(code, asOf);
    return fund &&
      fund.category !== 'qdii' &&
      /^(股票型|混合型|债券型|指数型|货币型|FOF)(?:-|$)/i.test(fund.type?.trim() ?? '')
      ? deps.calendar
      : null;
  }

  /** Loads a source and records when its result was observed (returned or failed). */
  async function observed<T>(load: () => Promise<T>): Promise<[T, Date]> {
    const result = await load();
    return [result, deps.clock.now()];
  }

  function remember(code: string, entry: CacheEntry): void {
    cache.delete(code);
    cache.set(code, entry);
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }

  const domesticEstimates = {
    async batch(codes: readonly string[], now: Date): Promise<EstimateBatch> {
      const status = marketStatus(now, deps.calendar);
      const time = now.toISOString();
      if (deps.calendar.hasCoverage?.(now) !== true) {
        return {
          marketStatus: status,
          time,
          items: codes.map((code) => ({ code, status: 'unavailable', estimate: null })),
        };
      }
      if (status === 'pre_market' || status === 'holiday') {
        return { marketStatus: status, time, items: codes.map((code) => offHours(code, status)) };
      }

      const nowMs = now.getTime();
      const resolved = new Map<string, Estimate | null>();
      const verify = baseVerifier(deps.nav, fundCalendar, now);
      const cachedSources = new Map<string, SourceEstimate>();
      for (const code of codes) {
        const entry = cache.get(code);
        if (entry && entry.expiresAt > nowMs && entry.source) {
          cachedSources.set(code, entry.source);
        }
      }
      // A cached source was observed when it was written, before this lookup.
      const checkedCache = await verify(cachedSources, deps.clock.now());
      for (const code of codes) {
        const entry = cache.get(code);
        if (entry && entry.expiresAt > nowMs) {
          if (entry.estimate === null || checkedCache.has(code)) resolved.set(code, entry.estimate);
          else cache.delete(code);
        }
      }

      const missing = codes.filter((code) => !resolved.has(code));
      if (missing.length > 0) {
        const today = shanghaiDate(now);
        const primary = await verify(
          ...(await observed(() =>
            trySource('tiantian', () => fetchTiantianEstimates(deps.upstream, missing, today)),
          )),
        );
        const rest = missing.filter((code) => !primary.has(code));
        const secondary =
          rest.length > 0
            ? await verify(
                ...(await observed(() =>
                  trySource('sina', () => fetchSinaEstimates(deps.upstream, rest, today)),
                )),
              )
            : new Map<string, SourceEstimate>();
        // 只有估值通过行格式、数值、当日与基准核对、被实际采纳时，才算该来源成功。
        if (primary.size > 0) deps.upstream.recordSuccess?.('tiantian');
        if (secondary.size > 0) deps.upstream.recordSuccess?.('sina');

        const calculated = new Map<string, SourceEstimate>();
        for (const code of missing) {
          if (primary.has(code) || secondary.has(code)) continue;
          try {
            const candidate = await calculatedService.current(code, now);
            // Every participating quote was observed before calculation finished.
            if (
              candidate &&
              (await verify(new Map([[code, candidate]]), deps.clock.now())).has(code)
            ) {
              calculated.set(code, candidate);
              // Quotes fetched for the calculation count only once the estimate is adopted.
              for (const source of candidate.fetchedQuoteSources)
                deps.upstream.recordSuccess?.(source);
            }
          } catch (error) {
            // A missing report or quote is an unavailable estimate. Upstream adapters normally
            // expose UpstreamError; defensive handling keeps a broken optional fallback isolated.
            if (error instanceof UpstreamError) {
              console.warn(
                '[bafang-core] calculated estimate unavailable',
                code,
                error.kind,
                error.message,
              );
            } else {
              console.warn('[bafang-core] calculated estimate unavailable', code, String(error));
            }
          }
        }

        const closeAt = new Date(`${today}T15:00:00+08:00`).getTime();
        const nextOpenMs = nextMarketOpen(now, deps.calendar).getTime();
        for (const code of missing) {
          const fromPrimary = primary.get(code);
          const fromSecondary = secondary.get(code);
          const estimate = fromPrimary
            ? toEstimate(fromPrimary, 'tiantian', false)
            : fromSecondary
              ? toEstimate(fromSecondary, 'sina', true)
              : calculated.has(code)
                ? toEstimate(calculated.get(code)!, 'calculated', true)
                : null;
          const closingEstimate =
            status === 'closed' && estimate !== null && Date.parse(estimate.time) >= closeAt;
          remember(code, {
            estimate,
            source: fromPrimary ?? fromSecondary ?? null,
            expiresAt:
              estimate?.source === 'calculated'
                ? nowMs
                : closingEstimate
                  ? nextOpenMs
                  : nowMs + TRADING_TTL_MS,
          });
          resolved.set(code, estimate);
        }
      }

      return {
        marketStatus: status,
        time,
        items: codes.map((code) => {
          const estimate = resolved.get(code) ?? null;
          return { code, status: estimate ? 'estimated' : 'unavailable', estimate };
        }),
      };
    },
  };

  return {
    async batch(codes, now = deps.clock.now()) {
      const groups = await Promise.all(codes.map((code) => estimateKind(code, now)));
      const [domestic, overseas, unknown] = await Promise.all([
        domesticEstimates.batch(
          codes.filter((_code, i) => groups[i] === 'domestic'),
          now,
        ),
        Promise.all(
          codes
            .filter((_code, i) => groups[i] === 'qdii')
            .map((code) => qdiiEstimates.item(code, now)),
        ),
        Promise.all(
          codes
            .filter((_code, i) => groups[i] === 'unknown')
            .map(async (code): Promise<EstimateItem> => ({
              code,
              status: 'unavailable',
              estimate: null,
              ...(await qdiiEstimates.unclassified(code, now)),
            })),
        ),
      ]);
      const items = new Map(
        [...domestic.items, ...overseas, ...unknown].map((item) => [item.code, item]),
      );
      return { ...domestic, items: codes.map((code) => items.get(code)!) };
    },
    async intraday(code, asOf = deps.clock.now()) {
      const status = marketStatus(asOf, deps.calendar);
      const empty: IntradayEstimate = {
        code,
        tradeDate: shanghaiDate(asOf),
        status: 'unavailable',
        source: 'calculated',
        fallback: true,
        referenceOnly: true,
        calculation: null,
        points: [],
        coverage: { returnedPoints: 0, omittedPoints: 0 },
      };
      const kind = await estimateKind(code, asOf);
      if (kind === 'qdii') {
        const { status, qdii, latestNav, unavailableReason } = await qdiiEstimates.item(
          code,
          asOf,
          true,
        );
        return { ...empty, status, qdii, latestNav, unavailableReason };
      }
      if (kind === 'unknown')
        return { ...empty, ...(await qdiiEstimates.unclassified(code, asOf)) };
      if (deps.calendar.hasCoverage?.(asOf) !== true) return empty;
      if (status === 'pre_market' || status === 'holiday') return { ...empty, status };
      const calendar = await fundCalendar(code, asOf);
      if (!calendar) return empty;
      const base = await deps.nav.latestBefore(code, empty.tradeDate, asOf);
      if (
        !base ||
        base.date !== previousTradingDate(empty.tradeDate, calendar) ||
        !formatNav(base.unitNav)
      )
        return empty;
      return calculatedService.intraday(code, asOf);
    },
  };
}

function offHours(code: string, status: 'pre_market' | 'holiday'): EstimateItem {
  return { code, status, estimate: null };
}

function toEstimate(source: SourceEstimate, name: EstimateSource, fallback: boolean): Estimate {
  return {
    changePercent: source.changePercent,
    value: source.value,
    time: source.time.toISOString(),
    source: name,
    sourceName: ESTIMATE_SOURCE_NAMES[name],
    fallback,
    referenceOnly: true,
    ...('calculation' in source ? { calculation: source.calculation as Calculation } : {}),
  };
}

/**
 * 按「估值日期之前最近一期已公布净值」核对每条估值的基准，只留下基准相符的估值；
 * 过期的、以及期望基准查不到（净值上游失败或没有净值数据）的估值都去掉。
 * 同一批次里对同一只基金的净值查询只做一次。
 */
function baseVerifier(
  nav: NavService,
  fundCalendar: (code: string, asOf: Date) => Promise<TradingCalendar | null>,
  asOf: Date,
) {
  const lookups = new Map<string, Promise<{ date: string; unitNav: string } | null>>();

  function expectedBase(code: string, date: string) {
    const key = `${code}:${date}`;
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = nav.latestBefore(code, date, asOf).catch((error: unknown) => {
        if (!(error instanceof UpstreamError)) throw error;
        console.warn('[bafang-core] estimate base unavailable', code, error.kind, error.message);
        return null;
      });
      lookups.set(key, lookup);
    }
    return lookup;
  }

  async function undatedBaseDate(
    code: string,
    source: SourceEstimate,
    date: string,
    previousDate: string,
    calendar: TradingCalendar,
  ): Promise<string | null> {
    const precedingDate = previousTradingDate(previousDate, calendar);
    if (!precedingDate) return null;
    try {
      const history = (await nav.history(code, '1m', asOf))?.filter((point) => point.date < date);
      if (!history?.some((point) => point.date === precedingDate)) return null;
      if (history.some((point) => formatNav(point.unitNav) === null)) return null;
      const matches = history.filter((point) => formatNav(point.unitNav) === source.base.unitNav);
      // 不能只取最近一个相等的数值：重复净值无法区分来源究竟使用了哪一天。
      // 前一期也必须在窗口内，避免仅有一条净值时把历史不足误认为唯一匹配。
      return matches.length === 1 && matches[0]!.date === previousDate ? previousDate : null;
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      console.warn('[bafang-core] estimate history unavailable', code, error.kind, error.message);
      return null;
    }
  }

  return async (
    candidates: Map<string, SourceEstimate>,
    observedAt: Date,
  ): Promise<Map<string, SourceEstimate>> => {
    const checked = await Promise.all(
      [...candidates].map(async ([code, source]) => {
        const date = shanghaiDate(source.time);
        const calendar = await fundCalendar(code, asOf);
        const previousDate = calendar ? previousTradingDate(date, calendar) : null;
        const expected = previousDate ? await expectedBase(code, date) : null;
        const baseDate =
          source.base.date === null && calendar && previousDate && expected?.date === previousDate
            ? await undatedBaseDate(code, source, date, previousDate, calendar)
            : source.base.date;
        const matches =
          calendar !== null &&
          sourceUsable(source.time, observedAt, calendar) &&
          expected !== null &&
          expected.date === previousDate &&
          formatNav(expected.unitNav) === source.base.unitNav &&
          baseDate === expected.date;
        return [code, matches ? source : null] as const;
      }),
    );
    const accepted = new Map<string, SourceEstimate>();
    for (const [code, source] of checked) if (source) accepted.set(code, source);
    return accepted;
  };
}

/**
 * 来源估值按它被取回（观察到）的时刻判定，与重仓股报价同一口径：不能晚于取回时刻，
 * 不能来自盘前或休市；盘中沿用行情的五分钟预算，午休允许沿用 11:30 的午前快照，
 * 收盘后保留已完成的收盘点。取回慢不会让当时有效的估值被当成未来数据。
 */
function sourceUsable(sourceTime: Date, asOf: Date, calendar: TradingCalendar): boolean {
  if (
    sourceTime.getTime() > asOf.getTime() ||
    shanghaiDate(sourceTime) !== shanghaiDate(asOf) ||
    !calendar.isTradingDay(asOf)
  )
    return false;
  const sourceMinute = shanghaiMinutesOfDay(sourceTime);
  const requestMinute = shanghaiMinutesOfDay(asOf);
  if (sourceMinute < 570) return false;
  // A source may timestamp a closing estimate after 15:00, but only after the request has closed.
  if (requestMinute < 900 && sourceMinute > 900) return false;
  const lunch = requestMinute >= 690 && requestMinute < 780;
  if (requestMinute >= 570 && requestMinute < 900) {
    const target = lunch
      ? new Date(`${shanghaiDate(asOf)}T11:30:00+08:00`).getTime()
      : asOf.getTime();
    return target - sourceTime.getTime() <= 5 * 60_000;
  }
  return true;
}

/** 只在有可靠日历且能找到前一个交易日时接受估值。 */
function previousTradingDate(date: string, calendar: TradingCalendar): string | null {
  const start = new Date(`${date}T12:00:00+08:00`);
  if (calendar.hasCoverage?.(start) !== true) return null;
  const noon = start.getTime();
  for (let offset = 1; offset <= 366; offset++) {
    const day = new Date(noon - offset * 24 * 3600_000);
    if (calendar.hasCoverage?.(day) !== true) return null;
    if (calendar.isTradingDay(day)) return shanghaiDate(day);
  }
  return null;
}

/** 单个来源整体失败时记一条日志并视为「这个来源没有估值」，交给下一级。 */
async function trySource(
  name: EstimateSource,
  load: () => Promise<Map<string, SourceEstimate>>,
): Promise<Map<string, SourceEstimate>> {
  try {
    return await load();
  } catch (error) {
    if (!(error instanceof UpstreamError)) throw error;
    console.warn('[bafang-core] estimate source failed', name, error.kind, error.message);
    return new Map();
  }
}

/**
 * 按交易日历返回下一个开盘时刻（09:30 Asia/Shanghai）：今天是交易日且还没到 09:30 就是今天，
 * 否则是之后第一个交易日。
 */
function nextMarketOpen(now: Date, calendar: TradingCalendar): Date {
  const today = shanghaiDate(now);
  const openToday = new Date(`${today}T${MARKET_OPEN}:00+08:00`);
  if (calendar.isTradingDay(now) && openToday.getTime() > now.getTime()) return openToday;
  const noon = new Date(`${today}T12:00:00+08:00`).getTime();
  for (let offset = 1; offset <= 366; offset++) {
    const day = new Date(noon + offset * 24 * 3600_000);
    if (calendar.hasCoverage?.(day) !== true) return new Date(now.getTime() + TRADING_TTL_MS);
    if (calendar.isTradingDay(day)) {
      return new Date(`${shanghaiDate(day)}T${MARKET_OPEN}:00+08:00`);
    }
  }
  // 一年内找不到交易日只可能是日历数据异常；退回短缓存，不长期持有。
  return new Date(now.getTime() + TRADING_TTL_MS);
}
