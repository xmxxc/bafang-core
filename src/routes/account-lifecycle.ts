import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { deleteCookie, getCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import { getAuth, SESSION_COOKIE } from '../auth/middleware';
import type { Clock } from '../clock';
import type { Db } from '../db';
import { errorBody, ErrorResponseSchema } from '../errors';
import { createAccountLifecycle } from '../platform/account-lifecycle';
import { planSchema } from '../platform/plan-schema';
import { TradeSchema } from './trades';

const exportPath = '/v1/me/export';
const deletionPath = '/v1/me/deletion';
const instant = z.iso.datetime();
const day = z.iso.date();
const decimal = z.string();
const exportSchema = z
  .object({
    version: z.literal(1),
    exportedAt: instant,
    user: z.object({ id: z.uuid(), nickname: z.string().nullable(), createdAt: instant }),
    channels: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        sortOrder: z.number().int(),
        createdAt: instant,
      }),
    ),
    positions: z.array(
      z.object({
        id: z.uuid(),
        channelId: z.uuid(),
        fundCode: z.string(),
        shares: decimal,
        totalCost: decimal,
        realizedGain: decimal,
        realizedGainCost: decimal,
        snapshotDate: day,
        createdAt: instant,
        updatedAt: instant,
      }),
    ),
    trades: z.array(TradeSchema.extend({ createdAt: instant }).openapi('StudioExportTradeV1')),
    switches: z.array(
      z.object({ id: z.uuid(), sourcePositionId: z.uuid(), targetFundCode: z.string() }),
    ),
    watchlist: z.array(
      z.object({
        kind: z.enum(['fund', 'index']),
        code: z.string(),
        anchorPrice: decimal.nullable(),
        anchorAt: z.string().nullable(),
        createdAt: instant,
      }),
    ),
    recurringPlans: z.array(
      planSchema
        .omit({ nextRunDate: true })
        .extend({
          cursorDate: day
            .nullable()
            .openapi({ description: '下一期名义日期，执行日按交易日历计算' }),
          createdAt: instant,
        })
        .openapi('StudioExportRecurringPlanV1'),
    ),
    accessTokens: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        scope: z.enum(['read', 'write']),
        createdAt: instant,
        lastUsedAt: instant.nullable(),
        revokedAt: instant.nullable(),
      }),
    ),
  })
  .openapi('StudioAccountExportV1');

const security = [{ SessionCookie: [] }];
const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const errors = {
  401: { description: '需要有效的网页 Cookie 会话', content: errorContent },
  500: { description: '内部错误', content: errorContent },
  503: { description: '数据库不可用', content: errorContent },
};

const exportRoute = createRoute({
  method: 'get',
  path: exportPath,
  tags: ['account'],
  security,
  summary: '导出自己的数据',
  responses: {
    200: {
      description: '版本化用户数据',
      content: { 'application/json': { schema: exportSchema } },
    },
    ...errors,
  },
});

const deletionStatusRoute = createRoute({
  method: 'get',
  path: deletionPath,
  tags: ['account'],
  security,
  summary: '查询用户删除状态',
  responses: {
    200: {
      description: '删除状态和到期时间',
      content: {
        'application/json': {
          schema: z.object({ pending: z.boolean(), deleteAt: instant.nullable() }),
        },
      },
    },
    ...errors,
  },
});

const deletionRequestRoute = createRoute({
  method: 'post',
  path: deletionPath,
  tags: ['account'],
  security,
  summary: '申请删除用户',
  description: '撤销所有会话和访问令牌。七天内重新登录可取消；到期后清理用户数据。',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: z.strictObject({ confirm: z.literal(true) }) } },
    },
  },
  responses: {
    202: {
      description: '已进入七天冷静期',
      content: { 'application/json': { schema: z.object({ deleteAt: instant }) } },
    },
    400: { description: '需要明确确认删除', content: errorContent },
    ...errors,
  },
});

export function registerAccountLifecycleRoutes(
  app: OpenAPIHono,
  db: Db | undefined,
  clock: Clock,
  requireLogin: MiddlewareHandler | null,
) {
  const lifecycle = db ? createAccountLifecycle(db, clock) : null;
  const requireWebCookie: MiddlewareHandler = async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    if (!getCookie(c, SESSION_COOKIE) || c.req.header('Authorization') !== undefined) {
      return c.json(errorBody('unauthorized', '需要有效的网页会话'), 401);
    }
    return requireLogin(c, async () => {
      if (getAuth(c).device !== 'web') {
        c.res = c.json(errorBody('unauthorized', '需要有效的网页会话'), 401);
        return;
      }
      await next();
    });
  };

  app.use(exportPath, requireWebCookie);
  app.use(deletionPath, requireWebCookie);

  app.openapi(exportRoute, async (c) => {
    if (!lifecycle) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { userId, sessionId } = getAuth(c);
    return c.json(await lifecycle.export(userId, sessionId), 200);
  });
  app.openapi(deletionStatusRoute, async (c) => {
    if (!lifecycle) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await lifecycle.deletionStatus(getAuth(c).userId), 200);
  });
  app.openapi(deletionRequestRoute, async (c) => {
    if (!lifecycle) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { userId, sessionId } = getAuth(c);
    const result = await lifecycle.scheduleDeletion(userId, sessionId);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
    return c.json(result, 202);
  });
}
