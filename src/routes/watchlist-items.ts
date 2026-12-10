import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { getAuth } from '../auth/middleware';
import { ErrorResponseSchema, errorBody } from '../errors';
import type { createWatchlistService } from '../platform/watchlist';
import { FundCodeSchema } from './funds';
import { MarketIndexSchema } from './market-indices';
import { watchlistDeleteRoute, watchlistListRoute, watchlistPutRoute } from './watchlist';

export const WatchlistAssetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('fund'), code: FundCodeSchema }),
  z.object({ kind: z.literal('index'), code: MarketIndexSchema.shape.code }),
]);

const params = z
  .object({
    kind: z.enum(['fund', 'index']),
    code: z.string().openapi({ description: '六位基金代码或大盘指数代码，须与 kind 对应' }),
  })
  .pipe(WatchlistAssetSchema);

const sourceDate = z
  .union([z.iso.date(), z.iso.datetime({ offset: true })])
  .nullable()
  .openapi({ description: '来源日期（基金净值）或行情时刻（指数），缺失时为 null' });
const price = z
  .string()
  .regex(/^\d+\.(?:\d{2}|\d{4})$/)
  .nullable();
export const WatchlistItemSchema = z
  .object({
    kind: z.enum(['fund', 'index']),
    code: z.union([FundCodeSchema, MarketIndexSchema.shape.code]),
    anchorPrice: price,
    anchorAt: sourceDate,
    currentPrice: price,
    quoteAt: sourceDate,
    changeSinceAnchorPercent: z
      .string()
      .regex(/^-?\d+\.\d{2}$/)
      .nullable(),
  })
  .openapi('WatchlistItem');

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const common = {
  tags: ['watchlist'],
  security: [{ SessionCookie: [] }, { SessionBearer: [] }] as Record<string, string[]>[],
};
const errors = {
  400: { description: '资产类型或代码不合法', content: errorContent },
  401: { description: '未登录或会话已失效', content: errorContent },
  500: { description: '内部错误', content: errorContent },
  503: { description: '数据库不可用', content: errorContent },
};
const itemResponse = {
  description: '自选项',
  content: { 'application/json': { schema: WatchlistItemSchema } },
};
const itemPath = '/v1/watchlist-items/{kind}/{code}';

export const watchlistItemsListRoute = createRoute({
  ...common,
  method: 'get',
  path: '/v1/watchlist-items',
  summary: '查看自己的自选基金和指数',
  description: '按加入时间、代码升序排列。行情不可用时，当前价、行情时刻与涨跌幅为 null。',
  responses: {
    200: {
      description: '自选列表',
      content: {
        'application/json': { schema: z.object({ items: z.array(WatchlistItemSchema) }) },
      },
    },
    ...errors,
  },
});

export const watchlistItemPutRoute = createRoute({
  ...common,
  method: 'put',
  path: itemPath,
  summary: '加入自选基金或指数',
  description: '首次加入时按可靠行情锚定。行情不可用时锚点为空，重复加入保留锚点和原顺序。',
  request: { params },
  responses: { 200: itemResponse, ...errors },
});

export const watchlistItemReanchorRoute = createRoute({
  ...common,
  method: 'post',
  path: '/v1/watchlist-items/{kind}/{code}/reanchor',
  summary: '重新锚定自选项',
  request: { params },
  responses: {
    200: itemResponse,
    404: { description: '自选项不存在', content: errorContent },
    409: { description: '没有可靠行情，原锚点保持不变', content: errorContent },
    ...errors,
  },
});

export const watchlistItemDeleteRoute = createRoute({
  ...common,
  method: 'delete',
  path: itemPath,
  summary: '移除自选项',
  description: '幂等移除，未加入时也成功。',
  request: { params },
  responses: { 204: { description: '已移除' }, ...errors },
});

export function registerWatchlistRoutes(
  app: OpenAPIHono,
  service: ReturnType<typeof createWatchlistService> | null,
  requireLogin: MiddlewareHandler | null,
) {
  const protectedRoute: MiddlewareHandler = async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  };
  app.use('/v1/watchlist/*', protectedRoute);
  app.use('/v1/watchlist-items/*', protectedRoute);

  app.openapi(watchlistListRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await service.listFunds(getAuth(c).userId) }, 200);
  });
  app.openapi(watchlistPutRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await service.putFund(getAuth(c).userId, c.req.valid('param').code);
    return c.body(null, 204);
  });
  app.openapi(watchlistDeleteRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await service.remove(getAuth(c).userId, { kind: 'fund', code: c.req.valid('param').code });
    return c.body(null, 204);
  });

  app.openapi(watchlistItemsListRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await service.list(getAuth(c).userId) }, 200);
  });
  app.openapi(watchlistItemPutRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await service.put(getAuth(c).userId, c.req.valid('param')), 200);
  });
  app.openapi(watchlistItemReanchorRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await service.reanchor(getAuth(c).userId, c.req.valid('param')), 200);
  });
  app.openapi(watchlistItemDeleteRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await service.remove(getAuth(c).userId, c.req.valid('param'));
    return c.body(null, 204);
  });
}
