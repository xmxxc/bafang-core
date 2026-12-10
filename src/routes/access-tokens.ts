import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { getCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import { getAuth, SESSION_COOKIE } from '../auth/middleware';
import type { Clock } from '../clock';
import type { Db } from '../db';
import { errorBody, ErrorResponseSchema } from '../errors';
import {
  issueAccessToken,
  listAccessTokens,
  revokeAccessToken,
  type AccessTokenMetadata,
} from '../platform/tokens';

export const ACCESS_TOKENS_PATH = '/v1/me/access-tokens';

const scope = z.enum(['read', 'write']);
const metadata = z.object({
  id: z.uuid(),
  name: z.string(),
  scope,
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
const security = [{ SessionCookie: [] }];
const content = { 'application/json': { schema: ErrorResponseSchema } };
const errors = {
  401: { description: '需要有效的网页 Cookie 会话', content },
  500: { description: '内部错误', content },
  503: { description: '数据库不可用', content },
};

const listRoute = createRoute({
  method: 'get',
  path: ACCESS_TOKENS_PATH,
  tags: ['access-tokens'],
  security,
  summary: '查看自己的访问令牌',
  responses: {
    200: {
      description: '访问令牌的元数据，含已撤销的令牌',
      content: { 'application/json': { schema: z.object({ items: z.array(metadata) }) } },
    },
    ...errors,
  },
});

const issueRoute = createRoute({
  method: 'post',
  path: ACCESS_TOKENS_PATH,
  tags: ['access-tokens'],
  security,
  summary: '签发访问令牌',
  description: '默认只读。仅在签发成功时返回一次令牌明文。',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.strictObject({
            name: z
              .string()
              .trim()
              .min(1)
              .max(80)
              .refine((value) => !value.includes('\0')),
            scope: scope.default('read'),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: '令牌及元数据',
      content: { 'application/json': { schema: z.object({ token: z.string(), item: metadata }) } },
    },
    400: { description: '请求格式不合法', content },
    403: { description: '用户已申请删除', content },
    ...errors,
  },
});

const revokeRoute = createRoute({
  method: 'delete',
  path: `${ACCESS_TOKENS_PATH}/{id}`,
  tags: ['access-tokens'],
  security,
  summary: '撤销自己的访问令牌',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    204: { description: '已撤销，重复操作仍返回成功' },
    400: { description: '令牌 ID 格式不合法', content },
    404: { description: '未找到访问令牌', content },
    ...errors,
  },
});

function serializeMetadata(item: AccessTokenMetadata) {
  return {
    id: item.id,
    name: item.name,
    scope: item.scope,
    createdAt: item.createdAt.toISOString(),
    lastUsedAt: item.lastUsedAt?.toISOString() ?? null,
    revokedAt: item.revokedAt?.toISOString() ?? null,
  };
}

export function registerAccessTokenRoutes(
  app: OpenAPIHono,
  db: Db | undefined,
  clock: Clock,
  requireLogin: MiddlewareHandler | null,
): void {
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

  app.use(`${ACCESS_TOKENS_PATH}/*`, requireWebCookie);

  app.openapi(listRoute, async (c) => {
    if (!db) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const items = await listAccessTokens(db, getAuth(c).userId);
    return c.json({ items: items.map(serializeMetadata) }, 200);
  });

  app.openapi(issueRoute, async (c) => {
    if (!db) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { userId, sessionId } = getAuth(c);
    const created = await issueAccessToken(db, userId, sessionId, c.req.valid('json'), clock.now());
    if (!created) return c.json(errorBody('account_deletion_pending', '用户已申请删除'), 403);
    return c.json({ token: created.token, item: serializeMetadata(created.item) }, 201);
  });

  app.openapi(revokeRoute, async (c) => {
    if (!db) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { id } = c.req.valid('param');
    const revoked = await revokeAccessToken(db, getAuth(c).userId, id, clock.now());
    if (!revoked) return c.json(errorBody('not_found', '未找到访问令牌'), 404);
    return c.body(null, 204);
  });
}
