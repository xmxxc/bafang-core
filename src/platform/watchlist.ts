import { and, eq } from 'drizzle-orm';
import { AuthError } from '../auth/service';
import { shanghaiDate, type Clock } from '../clock';
import type { Db } from '../db';
import { users, watchlistItems } from '../db/schema';
import { divRound, formatFixed, type Fixed } from '../fixed-point';
import type { IndexCode, IndexService } from '../market/indices';
import type { NavService } from '../market/nav';
import {
  createWatchlistQuoteLoader,
  watchlistPrice,
  type WatchlistQuote,
} from './watchlist-quotes';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type StoredItem = typeof watchlistItems.$inferSelect;

export type WatchlistAsset = { kind: 'fund'; code: string } | { kind: 'index'; code: IndexCode };

export interface WatchlistItem {
  kind: WatchlistAsset['kind'];
  code: string;
  anchorPrice: string | null;
  anchorAt: string | null;
  currentPrice: string | null;
  quoteAt: string | null;
  changeSinceAnchorPercent: string | null;
}

export class WatchlistError extends Error {
  private constructor(
    readonly code: 'not_found' | 'upstream_unavailable',
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
    this.name = 'WatchlistError';
  }

  static missing() {
    return new WatchlistError('not_found', '自选项不存在', 404);
  }

  static missingQuote() {
    return new WatchlistError('upstream_unavailable', '没有可用于锚定的行情', 409);
  }
}

function itemKey(userId: string, asset: WatchlistAsset) {
  return and(
    eq(watchlistItems.userId, userId),
    eq(watchlistItems.kind, asset.kind),
    eq(watchlistItems.fundCode, asset.code),
  );
}

function changePercent(anchor: Fixed | null, quote: Fixed | null) {
  if (!anchor || !quote) return null;
  return formatFixed({
    value: divRound((quote.value - anchor.value) * 10_000n, anchor.value),
    scale: 2,
  });
}

function predatesAnchor(quoteAt: string, anchorAt: string) {
  const dateOnly = (value: string) => value.length === 10;
  if (!dateOnly(quoteAt) && !dateOnly(anchorAt)) {
    return Date.parse(quoteAt) < Date.parse(anchorAt);
  }
  const sourceDay = (value: string) => (dateOnly(value) ? value : shanghaiDate(new Date(value)));
  return sourceDay(quoteAt) < sourceDay(anchorAt);
}

function toItem(item: StoredItem, quote: WatchlistQuote | undefined): WatchlistItem {
  const anchor = watchlistPrice(item.kind, item.anchorPrice);
  const comparable = quote && item.anchorAt && !predatesAnchor(quote.at, item.anchorAt);
  return {
    kind: item.kind,
    code: item.fundCode,
    anchorPrice: anchor && formatFixed(anchor),
    anchorAt: item.anchorAt,
    currentPrice: quote ? formatFixed(quote.price) : null,
    quoteAt: quote?.at ?? null,
    changeSinceAnchorPercent: comparable ? changePercent(anchor, quote.price) : null,
  };
}

export function createWatchlistService(deps: {
  db: Db | Transaction;
  nav: Pick<NavService, 'latest'>;
  indices: IndexService;
  clock: Clock;
}) {
  const { db } = deps;
  const loadQuotes = createWatchlistQuoteLoader(deps);

  async function mutate<T>(userId: string, action: (tx: Transaction) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => {
      // 账号合并持有排他锁，等已开始的自选写入完成后才复制。
      const [user] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .for('share');
      if (!user) throw new AuthError('unauthorized', '需要有效会话', 401);
      return action(tx);
    });
  }

  return {
    async list(userId: string, page?: { limit: number; offset: number }): Promise<WatchlistItem[]> {
      const query = db
        .select()
        .from(watchlistItems)
        .where(eq(watchlistItems.userId, userId))
        .orderBy(watchlistItems.createdAt, watchlistItems.fundCode);
      const records = await (page ? query.limit(page.limit).offset(page.offset) : query);
      const quotes = await loadQuotes(
        records.map(({ kind, fundCode }) => ({ kind, code: fundCode })),
      );
      return records.map((item) => toItem(item, quotes.get(item.fundCode)));
    },
    async listFunds(userId: string) {
      return db
        .select({ code: watchlistItems.fundCode })
        .from(watchlistItems)
        .where(and(eq(watchlistItems.userId, userId), eq(watchlistItems.kind, 'fund')))
        .orderBy(watchlistItems.createdAt, watchlistItems.fundCode);
    },
    async put(userId: string, asset: WatchlistAsset): Promise<WatchlistItem> {
      const quote = (await loadQuotes([asset])).get(asset.code);
      const item = await mutate(userId, async (tx) => {
        const [row] = await tx
          .insert(watchlistItems)
          .values({
            userId,
            kind: asset.kind,
            fundCode: asset.code,
            anchorPrice: quote ? formatFixed(quote.price) : null,
            anchorAt: quote?.at ?? null,
          })
          .onConflictDoUpdate({
            target: [watchlistItems.userId, watchlistItems.fundCode],
            // Return the existing row atomically without replacing its anchor or order.
            set: { fundCode: asset.code },
          })
          .returning();
        return row!;
      });
      return toItem(item, quote);
    },
    async putFund(userId: string, code: string): Promise<void> {
      await mutate(userId, (tx) =>
        tx.insert(watchlistItems).values({ userId, fundCode: code }).onConflictDoNothing(),
      );
    },
    async reanchor(userId: string, asset: WatchlistAsset): Promise<WatchlistItem> {
      const where = itemKey(userId, asset);
      const [existing] = await db
        .select({ code: watchlistItems.fundCode })
        .from(watchlistItems)
        .where(where);
      if (!existing) throw WatchlistError.missing();

      const quote = (await loadQuotes([asset])).get(asset.code);
      if (!quote) throw WatchlistError.missingQuote();
      const item = await mutate(userId, async (tx) => {
        const [current] = await tx
          .select({ anchorAt: watchlistItems.anchorAt })
          .from(watchlistItems)
          .where(where)
          .for('update');
        if (!current) throw WatchlistError.missing();
        if (current.anchorAt && predatesAnchor(quote.at, current.anchorAt)) {
          throw WatchlistError.missingQuote();
        }
        const [updated] = await tx
          .update(watchlistItems)
          .set({ anchorPrice: formatFixed(quote.price), anchorAt: quote.at })
          .where(where)
          .returning();
        return updated!;
      });
      return toItem(item, quote);
    },
    async remove(userId: string, asset: WatchlistAsset): Promise<void> {
      await mutate(userId, (tx) => tx.delete(watchlistItems).where(itemKey(userId, asset)));
    },
  };
}
