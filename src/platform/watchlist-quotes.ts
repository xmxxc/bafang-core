import { shanghaiDate, type Clock } from '../clock';
import { parseFixed, type Fixed } from '../fixed-point';
import type { IndexService } from '../market/indices';
import type { NavService } from '../market/nav';
import { UpstreamError } from '../market/upstream';
import type { WatchlistItem } from './watchlist';

const QUOTE_BUDGET_MS = 5_000;
const MAX_CONCURRENT_NAV = 6;

export interface WatchlistQuote {
  price: Fixed;
  at: string;
}

export function watchlistPrice(kind: WatchlistItem['kind'], text: string | null) {
  if (text === null || !/^\d{1,20}(?:\.\d+)?$/.test(text)) return null;
  const price = parseFixed(text, kind === 'fund' ? 4 : 2, { round: true });
  return price && price.value > 0n && price.value < 10n ** BigInt(20 + price.scale) ? price : null;
}

export function createWatchlistQuoteLoader({
  nav,
  indices,
  clock,
}: {
  nav: Pick<NavService, 'latest'>;
  indices: IndexService;
  clock: Clock;
}) {
  return async function loadQuotes(assets: readonly Pick<WatchlistItem, 'kind' | 'code'>[]) {
    const quotes = new Map<string, WatchlistQuote>();
    if (assets.length === 0) return quotes;

    const asOf = clock.now();
    const today = shanghaiDate(asOf);
    const fundAssets = assets.filter(({ kind }) => kind === 'fund');
    const funds = fundAssets.values();
    const indexCodes = new Set(
      assets.filter(({ kind }) => kind === 'index').map(({ code }) => code),
    );
    let expired = false;

    async function loadFunds() {
      while (!expired) {
        const asset = funds.next().value;
        if (!asset) return;
        try {
          const navQuote = await nav.latest(asset.code, asOf);
          if (!navQuote) continue;
          const { navDate, unitNav } = navQuote;
          const date = new Date(`${navDate}T00:00:00Z`);
          if (
            !Number.isFinite(date.getTime()) ||
            date.toISOString().slice(0, 10) !== navDate ||
            navDate > today
          )
            continue;
          const price = watchlistPrice('fund', unitNav);
          if (price) quotes.set(asset.code, { price, at: navDate });
        } catch (error) {
          if (!(error instanceof UpstreamError)) throw error;
        }
      }
    }

    async function loadIndices() {
      if (indexCodes.size === 0) return;
      try {
        for (const index of await indices.list(asOf)) {
          if (!indexCodes.has(index.code) || !index.available || !index.quoteTime) continue;
          const time = Date.parse(index.quoteTime);
          if (!Number.isFinite(time) || time > clock.now().getTime()) continue;
          const price = watchlistPrice('index', index.point);
          if (price) quotes.set(index.code, { price, at: index.quoteTime });
        }
      } catch (error) {
        if (!(error instanceof UpstreamError)) throw error;
      }
    }

    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve();
      }, QUOTE_BUDGET_MS);
    });
    const fundWorkers = Array.from(
      { length: Math.min(fundAssets.length, MAX_CONCURRENT_NAV) },
      loadFunds,
    );
    try {
      await Promise.race([Promise.all([loadIndices(), ...fundWorkers]), budget]);
      // In-flight lookups may finish after the deadline while the existing services warm their caches.
      return new Map(quotes);
    } finally {
      expired = true;
      clearTimeout(timer);
    }
  };
}
