import { z } from 'zod';
import { createChannelService } from '../channels/service';
import { shanghaiDate } from '../clock';
import type { Db } from '../db';
import type { IndexService } from '../market/indices';
import { createPositionService } from '../positions/service';
import { createTradeService } from '../positions/trades';
import { FundCodeSchema } from '../routes/funds';
import { MarketIndexSchema } from '../routes/market-indices';
import { positionCalibrateRoute, positionCreateRoute } from '../routes/positions';
import { switchCreateRoute, tradeCreateRoute } from '../routes/trades';
import { withLedgerActor } from '../platform/actor';
import { createWatchlistService, type WatchlistAsset } from '../platform/watchlist';
import { mcpPositionSummary } from './position-summary';
import { createTradeReconciliation } from './settlement';
import { pageResult, pageSchema, type ToolRegistry } from './tools';

const uuid = z.uuid().toLowerCase();
const channelId = uuid.optional();
const positionId = uuid.describe('Your position ID');
const switchId = uuid.describe('Your switch ID');
const tradeId = uuid.describe('Pending trade ID');
const JSON_MEDIA_TYPE = 'application/json';
const submitTimingHint = 'Provide beforeCutoff when you supply submittedDate.';
const indexCode = MarketIndexSchema.shape.code;
const watchlistCode = z
  .union([FundCodeSchema, indexCode])
  .describe('Six-digit fund code or index code');

function watchlistAsset(code: string): WatchlistAsset {
  const parsed = indexCode.safeParse(code);
  return parsed.success ? { kind: 'index', code: parsed.data } : { kind: 'fund', code };
}

export function registerLedgerTools(
  { read, write }: ToolRegistry,
  deps: Omit<Parameters<typeof createPositionService>[0], 'db'> & {
    db: Db;
    indices: IndexService;
    settlementRunMinutes?: readonly number[];
  },
) {
  const { db, clock } = deps;
  const positions = createPositionService(deps);
  const trades = createTradeService(deps);
  const channels = createChannelService(db);
  const watchlist = createWatchlistService(deps);
  const reconcile = createTradeReconciliation(deps);

  read(
    'positions_list',
    'List your positions, optionally by channel. Includes cleared positions when requested.',
    pageSchema.extend({ channelId, includeCleared: z.boolean().default(false) }),
    async ({ channelId, includeCleared, limit, offset }, userId) =>
      pageResult(
        await positions.list(userId, channelId, includeCleared, { limit: limit + 1, offset }),
        limit,
        offset,
      ),
    true,
  );
  read(
    'position_detail',
    'Read one of your positions, with valuation and pending trade totals. Use trades_list for confirmation and scheduled checks.',
    z.strictObject({ positionId }),
    ({ positionId }, userId) => positions.get(userId, positionId),
    true,
  );
  read(
    'positions_summary',
    'Summarize your positions and gains, including cleared history. See dailyGain for the gain date, confirmation status and coverage of positions with shares.',
    z.strictObject({ channelId }),
    async ({ channelId }, userId) => {
      const items = await positions.list(userId, channelId, true, {
        limit: 101,
        requireComplete: true,
      });
      return mcpPositionSummary(items, shanghaiDate(clock.now()));
    },
    true,
  );
  read(
    'trades_list',
    'List ledger trades, confirmation status and scheduled automatic checks for one of your positions. A checkpoint is a scheduled review.',
    pageSchema.extend({ positionId }),
    async ({ positionId, limit, offset }, userId) => {
      const page = pageResult(
        await trades.list(userId, positionId, { limit: limit + 1, offset }),
        limit,
        offset,
      );
      return { ...page, ...(await reconcile(page.items, userId)) };
    },
    true,
  );
  read(
    'switch_detail',
    'Read both legs of a switch with their ledger confirmation status and scheduled automatic checks.',
    z.strictObject({ switchId }),
    async ({ switchId }, userId) => {
      const detail = await trades.getSwitch(userId, switchId);
      return { ...detail, ...(await reconcile(detail.items, userId, detail.targetFundCode)) };
    },
    true,
  );
  read(
    'watchlist_list',
    'List funds and indices on your watchlist with available quotes and anchors.',
    pageSchema,
    async ({ limit, offset }, userId) =>
      pageResult(await watchlist.list(userId, { limit: limit + 1, offset }), limit, offset),
    true,
  );
  read(
    'channels_list',
    'List your channels in display order.',
    pageSchema,
    async ({ limit, offset }, userId) =>
      pageResult(await channels.list(userId, { limit: limit + 1, offset }), limit, offset),
  );

  write(
    'position_create',
    'Create a holding snapshot in your channel. Supply either totalCost or unitPrice.',
    positionCreateRoute.request.body.content[JSON_MEDIA_TYPE].schema,
    (input, pat, tx) => createPositionService({ ...deps, db: tx }).create(pat.userId, input),
    { destructiveHint: false, openWorldHint: true },
  );
  write(
    'position_calibrate',
    'Replace the shares and cost of one of your positions. Supply either totalCost or unitPrice.',
    positionCalibrateRoute.request.body.content[JSON_MEDIA_TYPE].schema.safeExtend({ positionId }),
    ({ positionId, ...input }, pat, tx) =>
      createPositionService({ ...deps, db: tx }).calibrate(pat.userId, positionId, input),
    { destructiveHint: true, openWorldHint: true },
  );
  write(
    'trade_record',
    'Record a pending buy or sell in your fund ledger. Records a ledger entry only.',
    z.strictObject({
      positionId,
      trade:
        tradeCreateRoute.request.body.content[JSON_MEDIA_TYPE].schema.describe(submitTimingHint),
    }),
    ({ positionId, trade }, pat, tx) =>
      withLedgerActor({ kind: 'mcp', id: pat.id, name: pat.name }, () =>
        createTradeService({ ...deps, db: tx }).create(pat.userId, positionId, trade),
      ),
    { destructiveHint: false, openWorldHint: true },
  );
  write(
    'switch_create',
    'Record both pending legs of a same-channel fund switch in your ledger.',
    switchCreateRoute.request.body.content[JSON_MEDIA_TYPE].schema
      .safeExtend({ positionId })
      .describe(submitTimingHint),
    ({ positionId, ...input }, pat, tx) =>
      withLedgerActor({ kind: 'mcp', id: pat.id, name: pat.name }, () =>
        createTradeService({ ...deps, db: tx }).createSwitch(pat.userId, positionId, input),
      ),
    { destructiveHint: false, openWorldHint: true },
  );
  write(
    'trade_cancel',
    'Cancel a pending trade on one of your positions before confirmation.',
    z.strictObject({ positionId, tradeId }),
    async ({ positionId, tradeId }, pat, tx) => {
      await createTradeService({ ...deps, db: tx }).cancel(pat.userId, positionId, tradeId);
      return { cancelled: true };
    },
    { destructiveHint: true },
  );
  write(
    'switch_cancel',
    'Cancel both legs of a pending switch before confirmation, including an unattached incoming leg.',
    z.strictObject({ switchId, tradeId }),
    async ({ switchId, tradeId }, pat, tx) => {
      await createTradeService({ ...deps, db: tx }).cancelSwitch(pat.userId, switchId, tradeId);
      return { cancelled: true };
    },
    { destructiveHint: true },
  );
  write(
    'watchlist_add',
    'Add a fund or index to your watchlist.',
    z.strictObject({ code: watchlistCode }),
    async ({ code }, { userId }, tx) => {
      await createWatchlistService({ ...deps, db: tx }).put(userId, watchlistAsset(code));
      return { code, onWatchlist: true };
    },
    { destructiveHint: false, openWorldHint: true },
  );
  write(
    'watchlist_remove',
    'Remove a fund or index from your watchlist.',
    z.strictObject({ code: watchlistCode }),
    async ({ code }, { userId }, tx) => {
      await createWatchlistService({ ...deps, db: tx }).remove(userId, watchlistAsset(code));
      return { code, onWatchlist: false };
    },
    { destructiveHint: true },
  );
}
