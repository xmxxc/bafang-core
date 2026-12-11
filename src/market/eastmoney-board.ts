import { z } from 'zod';
import { shanghaiDate, type Clock } from '../clock';
import { UpstreamError, withDeadline, type UpstreamFetcher } from './upstream';

export const EXCHANGES = ['sh', 'sz', 'bj'] as const;
export type Exchange = (typeof EXCHANGES)[number];
export type BoardFeed = Exchange | 'industry' | 'flow';

const HOSTS = ['push2.eastmoney.com', 'push2delay.eastmoney.com'];
// 东方财富网页公开请求使用的客户端标识。
const WEB_CLIENT = 'b2884a393a59ad64002292a3e90d46a5';
const PAGE_SIZE = 100;
const MAX_ROWS = 8000;
const PAGE_CONCURRENCY = 3;
const SOURCE_DEADLINE_MS = 7000;
const INDUSTRY_FILTER = 'm:90 t:2';
const STOCK_FIELDS = 'f2,f3,f6,f12,f13,f14,f18,f124,f297';
const QUERIES = {
  sh: { filter: 'm:1 t:2,m:1 t:23', fields: STOCK_FIELDS },
  sz: { filter: 'm:0 t:6,m:0 t:80', fields: STOCK_FIELDS },
  bj: { filter: 'm:0 t:81 s:2048', fields: STOCK_FIELDS },
  industry: { filter: INDUSTRY_FILTER, fields: 'f3,f12,f14,f124,f297' },
  flow: { filter: INDUSTRY_FILTER, fields: 'f12,f14,f62,f66,f72,f124,f297' },
} satisfies Record<BoardFeed, { filter: string; fields: string }>;

const Row = z.record(z.string(), z.unknown());
const Page = z.object({
  rc: z.literal(0),
  data: z.object({
    total: z.number().int().positive().max(MAX_ROWS),
    diff: z.union([z.array(Row), z.record(z.string().regex(/^\d+$/), Row)]),
  }),
});
type Row = z.infer<typeof Row>;

interface BoardItem {
  code: string;
  name: string;
}

export interface StockItem extends BoardItem {
  exchange: Exchange;
  changePercent: number;
}
export interface StockQuote extends StockItem {
  direction: number;
}
export interface IndustryItem extends BoardItem {
  changePercent: number;
}
export interface FlowItem extends BoardItem {
  netInflowYuan: number;
}

type Items = { [K in Exchange]: StockQuote } & { industry: IndustryItem; flow: FlowItem };
export interface BoardSnapshot<T> {
  rows: T[];
  excluded: number;
  quoteTime: number | null;
}

type Parsed<T> = { item: T; quoteTime: number | null };
type Parser<T> = (row: Row, date: string, now: number) => Parsed<T> | null;

function bad(message: string): never {
  throw new UpstreamError('bad_response', message);
}

async function readPage(upstream: UpstreamFetcher, host: string, feed: BoardFeed, page: number) {
  const { filter, fields } = QUERIES[feed];
  const url = new URL(`https://${host}/api/qt/clist/get`);
  // 固定按证券代码翻页，避免盘中按涨跌幅排序导致跨页重复或漏项。
  url.search = new URLSearchParams({
    pn: String(page),
    pz: String(PAGE_SIZE),
    po: '0',
    np: '1',
    ut: WEB_CLIENT,
    fltt: '2',
    invt: '2',
    fid: 'f12',
    fs: filter,
    fields,
  }).toString();
  const body = await upstream.fetchText({
    url: url.href,
    referer: feed === 'flow' ? 'https://data.eastmoney.com/' : 'https://quote.eastmoney.com/',
  });
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    bad('eastmoney board returned invalid JSON');
  }
  const result = Page.safeParse(value);
  if (!result.success) bad('eastmoney board invalid page');
  return { total: result.data.data.total, rows: Object.values(result.data.data.diff) };
}

async function readList(upstream: UpstreamFetcher, host: string, feed: BoardFeed): Promise<Row[]> {
  const first = await readPage(upstream, host, feed, 1);
  const pageSize = first.rows.length;
  if (pageSize === 0 || pageSize > Math.min(PAGE_SIZE, first.total)) {
    bad('eastmoney board invalid page size');
  }
  // 上游可以把每页上限调小。只在末页接受不足一页。
  const pages = Math.ceil(first.total / pageSize);
  if (pages > Math.ceil(MAX_ROWS / PAGE_SIZE) * 2) bad('eastmoney board too many pages');

  const rows = first.rows;
  const seen = new Set<string>();
  function checkCodes(pageRows: Row[]) {
    for (const row of pageRows) {
      if (typeof row.f12 !== 'string' || !row.f12 || seen.has(row.f12)) {
        bad('eastmoney board invalid or duplicate code');
      }
      seen.add(row.f12);
    }
  }
  checkCodes(rows);

  for (let page = 2; page <= pages; page += PAGE_CONCURRENCY) {
    // 等待本批结束后再重试另一主机，避免并行翻页放大上游故障。
    const batch = await Promise.allSettled(
      Array.from({ length: Math.min(PAGE_CONCURRENCY, pages - page + 1) }, (_, index) =>
        readPage(upstream, host, feed, page + index),
      ),
    );
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason;
      const next = result.value;
      if (
        next.total !== first.total ||
        next.rows.length !== Math.min(pageSize, first.total - rows.length)
      ) {
        bad('eastmoney board incomplete paged list');
      }
      checkCodes(next.rows);
      rows.push(...next.rows);
    }
  }
  return rows;
}

function numeric(value: unknown): number | null {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    value = Number(value);
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name && name !== '-' && name !== '--' ? name : null;
}

function rowTime(row: Row, date: string, now: number): number | null | undefined {
  const stamp = numeric(row.f124);
  let quoteTime: number | null = null;
  if (stamp !== null && stamp !== 0) {
    const ms = stamp * 1000;
    if (
      !Number.isSafeInteger(stamp) ||
      ms <= 0 ||
      ms > now ||
      shanghaiDate(new Date(ms)) !== date
    ) {
      return undefined;
    }
    quoteTime = ms;
  }

  const field = row.f297;
  if (field !== undefined && field !== null && field !== '-' && field !== 0 && field !== '0') {
    const day = String(field);
    if (/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(day)) {
      if (day !== date && day !== date.replaceAll('-', '')) return undefined;
      return quoteTime;
    }
  }
  return quoteTime ?? undefined;
}

// 按交易所代码段排除存托凭证、B 股与其他非 A 股证券。
const STOCK_CODES: Record<Exchange, RegExp> = {
  sh: /^(?:60[0135]|688)\d{3}$/,
  sz: /^(?:000\d{3}|001[2-9]\d{2}|00[2-4]\d{3}|30[0-8]\d{3}|309[0-7]\d{2})$/,
  bj: /^920\d{3}$/,
};

function stockParser(exchange: Exchange): Parser<StockQuote> {
  return (row, date, now) => {
    const code = String(row.f12);
    if (!STOCK_CODES[exchange].test(code) || numeric(row.f13) !== (exchange === 'sh' ? 1 : 0)) {
      return null;
    }
    const name = nameOf(row.f14);
    const quoteTime = rowTime(row, date, now);
    const changePercent = numeric(row.f3);
    const price = numeric(row.f2) ?? 0;
    const previousClose = numeric(row.f18) ?? 0;
    // 停牌或尚无成交的证券有时仍带昨收和 0%。
    if (
      name === null ||
      quoteTime === undefined ||
      changePercent === null ||
      price <= 0 ||
      previousClose <= 0 ||
      (numeric(row.f6) ?? 0) <= 0
    )
      return null;
    const direction = Math.sign(price - previousClose);
    if (changePercent !== 0 && Math.sign(changePercent) !== direction) return null;
    return { item: { code, name, exchange, changePercent, direction }, quoteTime };
  };
}

function industryParser<T extends IndustryItem | FlowItem>(
  metric: (row: Row, item: BoardItem) => T | null,
): Parser<T> {
  return (row, date, now) => {
    const code = String(row.f12);
    const name = nameOf(row.f14);
    const quoteTime = rowTime(row, date, now);
    if (!/^BK\d{4,}$/.test(code) || name === null || quoteTime === undefined) return null;
    const item = metric(row, { code, name });
    return item === null ? null : { item, quoteTime };
  };
}

const PARSERS: { [K in BoardFeed]: Parser<Items[K]> } = {
  sh: stockParser('sh'),
  sz: stockParser('sz'),
  bj: stockParser('bj'),
  industry: industryParser((row, item) => {
    const changePercent = numeric(row.f3);
    return changePercent === null ? null : { ...item, changePercent };
  }),
  flow: industryParser((row, item) => {
    const netInflowYuan = numeric(row.f62);
    const extraLarge = numeric(row.f66);
    const large = numeric(row.f72);
    // 用来源的两档净额校验主力净额，给逐列小数舍入留出分币误差。
    if (
      netInflowYuan === null ||
      extraLarge === null ||
      large === null ||
      Math.abs(netInflowYuan - (extraLarge + large)) > 0.02
    )
      return null;
    return { ...item, netInflowYuan };
  }),
};

export async function fetchEastmoneyBoard<K extends BoardFeed>(
  upstream: UpstreamFetcher,
  feed: K,
  tradeDate: string,
  clock: Clock,
): Promise<BoardSnapshot<Items[K]>> {
  let failure: UpstreamError | undefined;
  for (const host of HOSTS) {
    try {
      const rawRows = await readList(withDeadline(upstream, SOURCE_DEADLINE_MS), host, feed);
      const now = clock.now().getTime();
      const rows: Items[K][] = [];
      let quoteTime: number | null = null;
      for (const raw of rawRows) {
        const parsed = PARSERS[feed](raw, tradeDate, now);
        if (!parsed) continue;
        rows.push(parsed.item);
        if (parsed.quoteTime !== null && (quoteTime === null || parsed.quoteTime > quoteTime)) {
          quoteTime = parsed.quoteTime;
        }
      }
      if (rows.length === 0)
        bad('eastmoney board has no usable rows for the expected trading date');
      upstream.recordSuccess?.('eastmoney');
      return { rows, excluded: rawRows.length - rows.length, quoteTime };
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      failure = error;
      console.warn('[bafang-core] eastmoney board', feed, host, error.kind, error.status ?? '');
    }
  }
  throw failure ?? new UpstreamError('network', 'eastmoney board unavailable');
}
