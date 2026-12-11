import { z } from 'zod';
import { buildQuote, parseDecimal, shanghaiTime, type Quote } from './quote';
import { UpstreamError, type UpstreamFetcher } from './upstream';

/**
 * 腾讯行情上游（股票与指数行情的主来源）。一次请求可取多只证券，代码用腾讯自己的写法，
 * 例如 `sh000001`、`sz399001`、`hkHSI`。地址属于行情模块内部的实现细节。
 */

const QUOTE_URL = 'https://qt.gtimg.cn/q=';
const REFERER = 'https://gu.qq.com/';

/** 响应里每只证券一行：v_<代码>="字段1~字段2~…"; */
const LINE = /^v_([A-Za-z0-9]+)="([^"]*)";?$/;
export const TENCENT_QUOTE_FIELD = {
  name: 1,
  code: 2,
  price: 3,
  prevClose: 4,
  volume: 6,
  time: 30,
  changePercent: 32,
} as const;

/**
 * 批量抓取报价。返回的 Map 对每个请求的代码都有一项：解析出可用报价时是 Quote，
 * 上游没有这只证券、字段缺失或不可解析时是 null（由调用方回退）。
 * 整个请求失败（超时、5xx、空响应体、完全无法识别的响应）时抛出 UpstreamError。
 */
export async function fetchTencentQuotes(
  upstream: UpstreamFetcher,
  symbols: readonly string[],
): Promise<Map<string, Quote | null>> {
  const rows = await fetchTencentQuoteFields(upstream, symbols);
  const quotes = new Map<string, Quote | null>();
  for (const symbol of symbols) {
    const fields = rows.get(symbol);
    quotes.set(symbol, fields ? toQuote(fields) : null);
  }
  return quotes;
}

export async function fetchTencentQuoteFields(
  upstream: UpstreamFetcher,
  symbols: readonly string[],
) {
  const text = await upstream.fetchText({
    url: QUOTE_URL + symbols.join(','),
    referer: REFERER,
    encoding: 'gbk',
  });
  const rows = new Map<string, string[]>();
  let recognized = false;
  for (const line of text.split(/\r?\n/)) {
    const match = LINE.exec(line.trim());
    if (!match) continue;
    recognized = true;
    rows.set(match[1]!, match[2]!.split('~'));
  }
  if (!recognized) {
    throw new UpstreamError('bad_response', 'tencent quote response has no recognizable lines');
  }
  return rows;
}

function toQuote(fields: string[]): Quote | null {
  const time = parseTencentQuoteTime(fields[TENCENT_QUOTE_FIELD.time]);
  if (!time) return null;
  return buildQuote(
    fields[TENCENT_QUOTE_FIELD.price],
    fields[TENCENT_QUOTE_FIELD.prevClose],
    time.date,
    time.at,
  );
}

/** A 股是 `20261106161401`，港股是 `2026/11/06 18:30:50`，都是 UTC+8 本地时间。 */
export function parseTencentQuoteTime(text: string | undefined): { date: string; at: Date } | null {
  const match =
    /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text ?? '') ??
    /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text ?? '');
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match as unknown as string[];
  const at = shanghaiTime(year!, month!, day!, hour, minute, second);
  if (
    Number.isNaN(at.getTime()) ||
    Number(hour) > 23 ||
    new Date(at.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10) !==
      `${year}-${month}-${day}`
  )
    return null;
  return { date: `${year}-${month}-${day}`, at };
}

const MINUTE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=';
/** 分时最后一分钟与实时报价允许的偏差：昨收的 0.5%，与同花顺分时的交叉校验相同。 */
const PRICE_TOLERANCE_DIVISOR = 200n;

export interface TencentIntradayPoint {
  time: Date;
  changePercent: number;
}

/**
 * 腾讯当日分时（同花顺分时的备用来源）。分时接口每行是 `HHMM 价格 累计量 累计额`，不带昨收；
 * 它附带的快照行给出昨收，另取一次独立的实时报价交叉校验：两处昨收必须完全一致，
 * 分时日期必须是报价的交易日，最后一分钟价格与报价相差不超过昨收的 0.5%。
 * 任何一项对不上都按协议错误抛出 UpstreamError，由调用方当作这只股票没有可信序列。
 * 返回报价供调用方按观察时刻判定时效；序列不插值、不前向填充，非交易时段标签被过滤。
 */
export async function fetchTencentIntraday(
  upstream: UpstreamFetcher,
  symbol: string,
): Promise<{ date: string; quote: Quote; points: TencentIntradayPoint[] }> {
  const [text, quotes] = await Promise.all([
    upstream.fetchText({ url: MINUTE_URL + symbol, referer: REFERER }),
    fetchTencentQuotes(upstream, [symbol]),
  ]);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new UpstreamError('bad_response', 'tencent minute response is not valid JSON');
  }
  const parsed = MinuteSchema.safeParse(body);
  if (!parsed.success || parsed.data.code !== 0)
    throw new UpstreamError('bad_response', 'tencent minute response did not match the shape');
  const entry = parsed.data.data[symbol];
  if (!entry) throw new UpstreamError('bad_response', 'tencent minute response missing symbol');
  const quote = quotes.get(symbol) ?? null;
  if (!quote) throw new UpstreamError('bad_response', 'tencent minute has no trusted quote');
  const embeddedPre = entry.qt?.[symbol]?.[TENCENT_QUOTE_FIELD.prevClose];
  const pre = quote.prevClose;
  if (parseDecimal(embeddedPre) === null || parseDecimal(embeddedPre) !== parseDecimal(pre))
    throw new UpstreamError('bad_response', 'tencent minute and quote previous close disagree');
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(entry.data.date);
  if (!match) throw new UpstreamError('bad_response', 'tencent minute has an invalid date');
  const [, year, month, day] = match as unknown as string[];
  const date = `${year}-${month}-${day}`;
  const check = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== date)
    throw new UpstreamError('bad_response', 'tencent minute has an impossible date');
  if (date !== quote.tradeDate)
    throw new UpstreamError('bad_response', 'tencent minute and quote trade dates disagree');

  const points = new Map<number, TencentIntradayPoint>();
  const rawPrices = new Map<number, bigint>();
  let last: bigint | null = null;
  for (const row of entry.data.data) {
    const [hhmm, price] = row.trim().split(/\s+/);
    if (!hhmm || !/^\d{4}$/.test(hhmm) || !price)
      throw new UpstreamError('bad_response', 'tencent minute contains a malformed point');
    const hour = Number(hhmm.slice(0, 2)),
      minute = Number(hhmm.slice(2));
    if (minute > 59 || hour > 23)
      throw new UpstreamError('bad_response', 'tencent minute contains an invalid clock label');
    const rawPrice = parseDecimal(price);
    if (rawPrice === null || rawPrice <= 0n)
      throw new UpstreamError('bad_response', 'tencent minute contains an invalid price');
    last = rawPrice;
    const label = hour * 60 + minute;
    if (!((label >= 570 && label <= 690) || (label >= 780 && label <= 900))) continue;
    const at = shanghaiTime(year!, month!, day!, hhmm.slice(0, 2), hhmm.slice(2)).getTime();
    const previous = rawPrices.get(at);
    if (previous !== undefined && previous !== rawPrice)
      throw new UpstreamError('bad_response', 'tencent minute contains conflicting labels');
    rawPrices.set(at, rawPrice);
    const point = buildQuote(price, pre, date, new Date(at));
    if (!point) throw new UpstreamError('bad_response', 'tencent minute contains an invalid price');
    points.set(at, { time: point.time, changePercent: point.changePercent });
  }
  if (last !== null) {
    const current = parseDecimal(quote.price)!;
    const drift = last > current ? last - current : current - last;
    if (drift * PRICE_TOLERANCE_DIVISOR > parseDecimal(pre)!)
      throw new UpstreamError('bad_response', 'tencent minute and quote prices disagree');
  }
  return {
    date,
    quote,
    points: [...points.values()].sort((a, b) => a.time.getTime() - b.time.getTime()),
  };
}

const MinuteSchema = z.object({
  code: z.number(),
  data: z.record(
    z.string(),
    z.object({
      data: z.object({ date: z.string(), data: z.array(z.string()) }),
      qt: z.record(z.string(), z.array(z.string())).optional(),
    }),
  ),
});
