import { z } from 'zod';
import { divRound } from '../fixed-point';
import type { Clock } from '../clock';
import { EXCHANGES, type BoardSnapshot, type Exchange, type StockQuote } from './board-data';
import { parseDecimal } from './quote';
import {
  fetchTencentQuoteFields,
  parseTencentQuoteTime,
  TENCENT_QUOTE_FIELD as FIELD,
} from './tencent';
import { UpstreamError, withDeadline, type UpstreamFetcher } from './upstream';

const SINA = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.';
const PAGE_SIZE = 100;
const MAX_STOCKS = 8000;
const QUOTE_BATCH = 600;
const StockPage = z.array(z.object({ symbol: z.string().regex(/^(?:sh|sz|bj)\d{6}$/) }));
// 排除存托凭证、B 股与旧三板代码。北交所股票使用 920 代码。
const STOCK_CODES: Record<Exchange, RegExp> = {
  sh: /^(?:60[0135]|688)\d{3}$/,
  sz: /^(?:000\d{3}|001[2-9]\d{2}|00[2-4]\d{3}|30[0-8]\d{3}|309[0-7]\d{2})$/,
  bj: /^920\d{3}$/,
};

function bad(message: string): never {
  throw new UpstreamError('bad_response', message);
}

async function readJson(upstream: UpstreamFetcher, url: string, referer: string): Promise<unknown> {
  const body = await upstream.fetchText({ url, referer });
  try {
    return JSON.parse(body);
  } catch {
    bad('market board returned invalid JSON');
  }
}

export async function fetchSinaStockRoster(upstream: UpstreamFetcher) {
  const feed = withDeadline(upstream, 25_000);
  const read = (path: string) => readJson(feed, SINA + path, 'https://finance.sina.com.cn/');
  const count = await read('getHQNodeStockCount?node=hs_a');
  const total = typeof count === 'string' && /^\d+$/.test(count) ? Number(count) : count;
  if (typeof total !== 'number' || !Number.isInteger(total) || total <= 0 || total > MAX_STOCKS) {
    bad('sina stock roster invalid count');
  }
  const symbols: Record<Exchange, string[]> = { sh: [], sz: [], bj: [] };
  let lastSymbol = '';
  for (let offset = 0; offset < total; offset += PAGE_SIZE) {
    const page = offset / PAGE_SIZE + 1;
    const rows = StockPage.safeParse(
      await read(`getHQNodeData?page=${page}&num=${PAGE_SIZE}&sort=symbol&asc=1&node=hs_a`),
    );
    if (!rows.success || rows.data.length !== Math.min(PAGE_SIZE, total - offset)) {
      bad('sina stock roster incomplete page');
    }
    for (const { symbol } of rows.data) {
      if (symbol <= lastSymbol) bad('sina stock roster unordered or duplicate symbol');
      lastSymbol = symbol;
      const exchange = symbol.slice(0, 2) as Exchange;
      if (STOCK_CODES[exchange].test(symbol.slice(2))) symbols[exchange].push(symbol);
    }
  }
  if (EXCHANGES.some((exchange) => symbols[exchange].length === 0)) {
    bad('sina stock roster missing an exchange');
  }
  upstream.recordSuccess?.('sina');
  return symbols;
}

function numberField(value: string | undefined): number | null {
  if (!value || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const result = Number(value);
  return Number.isFinite(result) ? result : null;
}

export async function fetchTencentStockBoard(
  upstream: UpstreamFetcher,
  exchange: Exchange,
  symbols: string[],
  date: string,
  clock: Clock,
): Promise<BoardSnapshot<StockQuote>> {
  const feed = withDeadline(upstream, 7_000);
  const rows: StockQuote[] = [];
  let quoteTime = 0;
  for (let offset = 0; offset < symbols.length; offset += QUOTE_BATCH) {
    const batch = symbols.slice(offset, offset + QUOTE_BATCH);
    const quotes = await fetchTencentQuoteFields(feed, batch);
    if (batch.some((symbol) => !quotes.has(symbol))) bad('tencent stock quote batch incomplete');
    for (const symbol of batch) {
      const fields = quotes.get(symbol)!;
      const code = symbol.slice(2);
      const name = fields[FIELD.name]?.trim();
      const time = parseTencentQuoteTime(fields[FIELD.time]);
      const price = parseDecimal(fields[FIELD.price]);
      const previousClose = parseDecimal(fields[FIELD.prevClose]);
      const volume = numberField(fields[FIELD.volume]);
      const changePercent = numberField(fields[FIELD.changePercent]);
      if (
        fields[FIELD.code] !== code ||
        !name ||
        name === '-' ||
        name === '--' ||
        !time ||
        time.date !== date ||
        time.at.getTime() > clock.now().getTime() ||
        price === null ||
        price <= 0n ||
        previousClose === null ||
        previousClose <= 0n ||
        volume === null ||
        volume <= 0 ||
        changePercent === null
      )
        continue;
      const direction = price === previousClose ? 0 : price > previousClose ? 1 : -1;
      const expected = Number(divRound((price - previousClose) * 10_000n, previousClose));
      // 两位百分比在半分位可因上游舍入规则相差一个最小单位。
      if (
        (changePercent !== 0 && Math.sign(changePercent) !== direction) ||
        Math.abs(changePercent * 100 - expected) > 1.000001
      )
        continue;
      rows.push({ code, name, exchange, changePercent, direction });
      quoteTime = Math.max(quoteTime, time.at.getTime());
    }
  }
  if (rows.length === 0) bad('tencent stock board has no usable rows for the trading date');
  upstream.recordSuccess?.('tencent');
  return { rows, excluded: symbols.length - rows.length, quoteTime };
}
