import { z } from 'zod';
import { parseFixed } from '../fixed-point';
import { shanghaiDate, type Clock } from '../clock';
import type { BoardSnapshot, FlowItem, IndustryItem } from './board-data';
import { UpstreamError, withDeadline, type UpstreamFetcher } from './upstream';

const REPORT_URL = 'https://datacenter.eastmoney.com/securities/api/data/get';
const REFERER = 'https://emdata.eastmoney.com/zjlx/index.html';
const PAGE_SIZE = 500;
const MAX_PAGES = 4;
const FIELDS = [
  'f3|06|INDEX_CODE|CHANGE_RATE',
  'MAIN_NETINFLOW|06|INDEX_CODE|MAIN_NETINFLOW',
  'f66|06|INDEX_CODE|EXTRA_LARGE',
  'f72|06|INDEX_CODE|LARGE',
  'f124|06|INDEX_CODE|QUOTE_STAMP',
  'f297|06|INDEX_CODE|TRADE_DATE',
];

const Row = z.object({
  BOARD_INNER_CODE: z.string().regex(/^\d+$/),
  BOARD_TYPE: z.literal('2'),
  INDEX_CODE: z.unknown().optional(),
  BOARD_NAME: z.unknown().optional(),
  CHANGE_RATE: z.unknown().optional(),
  MAIN_NETINFLOW: z.unknown().optional(),
  EXTRA_LARGE: z.unknown().optional(),
  LARGE: z.unknown().optional(),
  QUOTE_STAMP: z.unknown().optional(),
  TRADE_DATE: z.unknown().optional(),
});
const Page = z.object({
  success: z.literal(true),
  code: z.literal(0),
  result: z.object({
    pages: z.number().int().positive().max(MAX_PAGES),
    count: z
      .number()
      .int()
      .positive()
      .max(PAGE_SIZE * MAX_PAGES),
    data: z.array(Row).min(1).max(PAGE_SIZE),
  }),
});
type Row = z.infer<typeof Row>;

type IndustryBoards = {
  industry: BoardSnapshot<IndustryItem>;
  flow: BoardSnapshot<FlowItem>;
};

function bad(message: string): never {
  throw new UpstreamError('bad_response', message);
}

async function readPage(upstream: UpstreamFetcher, page: number) {
  const params = new URLSearchParams({
    type: 'RPT_FUNDFLOW_BOARDCODE',
    sty: 'ALL',
    source: 'SECURITIES',
    client: 'WAP',
    filter: '(BOARD_TYPE="2")',
    p: String(page),
    ps: String(PAGE_SIZE),
    st: 'BOARD_INNER_CODE',
    sr: '1',
    extraCols: FIELDS.join(','),
  });
  const body = await upstream.fetchText({ url: `${REPORT_URL}?${params}`, referer: REFERER });
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    bad('eastmoney industry report returned invalid JSON');
  }
  const result = Page.safeParse(value);
  if (!result.success) bad('eastmoney industry report invalid page');
  return result.data.result;
}

async function readList(upstream: UpstreamFetcher) {
  const first = await readPage(upstream, 1);
  const rows = first.data;
  const pageSize = rows.length;
  if (first.pages !== Math.ceil(first.count / pageSize))
    bad('eastmoney industry report incomplete');
  for (let page = 2; page <= first.pages; page++) {
    const next = await readPage(upstream, page);
    if (
      next.pages !== first.pages ||
      next.count !== first.count ||
      next.data.length !== Math.min(pageSize, first.count - rows.length)
    )
      bad('eastmoney industry report incomplete');
    rows.push(...next.data);
  }
  if (
    rows.length !== first.count ||
    new Set(rows.map((row) => row.BOARD_INNER_CODE)).size !== first.count
  ) {
    bad('eastmoney industry report incomplete or repeated rows');
  }
  return rows;
}

function numeric(value: unknown): number | null {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function yuanCents(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return parseFixed(String(value), 2, { round: true })?.value ?? null;
}

function rowTime(row: Row, date: string, now: number): number | null | undefined {
  const stamp = numeric(row.QUOTE_STAMP);
  const ms = stamp ? stamp * 1000 : null;
  if (
    ms !== null &&
    (!Number.isSafeInteger(stamp) || ms <= 0 || ms > now || shanghaiDate(new Date(ms)) !== date)
  ) {
    return undefined;
  }
  const day = String(row.TRADE_DATE);
  if (/^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(day)) {
    return day === date || day === date.replaceAll('-', '') ? ms : undefined;
  }
  return ms ?? undefined;
}

type DatedRows<T> = Map<string, { item: T; time: number | null } | null>;

function add<T extends { code: string }>(rows: DatedRows<T>, item: T, time: number | null) {
  const previous = rows.get(item.code);
  // 同一行情代码可能对应多条目录记录。冲突只影响该代码的当前指标。
  if (previous === undefined) rows.set(item.code, { item, time });
  else if (previous !== null) {
    rows.set(
      item.code,
      JSON.stringify(previous.item) === JSON.stringify(item)
        ? { item, time: Math.max(previous.time ?? 0, time ?? 0) || null }
        : null,
    );
  }
}

function snapshot<T>(items: DatedRows<T>, total: number): BoardSnapshot<T> {
  const rows: T[] = [];
  let quoteTime = 0;
  for (const value of items.values()) {
    if (value === null) continue;
    rows.push(value.item);
    quoteTime = Math.max(quoteTime, value.time ?? 0);
  }
  return { rows, quoteTime: quoteTime || null, excluded: total - rows.length };
}

export async function fetchEastmoneyIndustryBoards(
  upstream: UpstreamFetcher,
  tradeDate: string,
  clock: Clock,
): Promise<IndustryBoards> {
  const raw = await readList(withDeadline(upstream, 7_000));
  const now = clock.now().getTime();
  const priceRows: DatedRows<IndustryItem> = new Map();
  const flowRows: DatedRows<FlowItem> = new Map();
  for (const row of raw) {
    const code = row.INDEX_CODE;
    if (typeof code !== 'string' || !/^BK\d{4,}$/.test(code)) continue;
    const name = typeof row.BOARD_NAME === 'string' ? row.BOARD_NAME.trim() : '';
    const time = rowTime(row, tradeDate, now);
    if (!name || name === '-' || name === '--' || time === undefined) continue;
    const changePercent = numeric(row.CHANGE_RATE);
    const net = yuanCents(row.MAIN_NETINFLOW);
    const extraLarge = yuanCents(row.EXTRA_LARGE);
    const large = yuanCents(row.LARGE);
    if (changePercent !== null) add(priceRows, { code, name, changePercent }, time);
    if (
      net !== null &&
      extraLarge !== null &&
      large !== null &&
      net >= extraLarge + large - 2n &&
      net <= extraLarge + large + 2n &&
      Number.isSafeInteger(Number(net))
    )
      add(flowRows, { code, name, netInflowYuan: Number(net) / 100 }, time);
  }
  const industry = snapshot(priceRows, raw.length);
  const flow = snapshot(flowRows, raw.length);
  if (industry.rows.length > 0 || flow.rows.length > 0) upstream.recordSuccess?.('eastmoney');
  return { industry, flow };
}
