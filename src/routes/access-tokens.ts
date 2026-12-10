import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi';
import { getCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import { getAuth, SESSION_COOKIE } from '../auth/middleware';
import type { Clock } from '../clock';
import type { Db } from '../db';
import { errorBody, ErrorResponseSchema } from '../errors';
import { parseAccessTokenEncryptionKey } from '../platform/token-encryption';
import {
  issueAccessToken,
  listAccessTokens,
  revealAccessToken,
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
  revealable: z.boolean().openapi({ description: '未撤销且已存有加密副本' }),
});
const security = [{ SessionCookie: [] }];
const content = { 'application/json': { schema: ErrorResponseSchema } };
const errors = {
  401: { description: '需要有效的网页 Cookie 会话', content },
  500: { description: '内部错误', content },
  503: { description: '数据库不可用', content },
};

const secretErrors = {
  ...errors,
  503: { description: '数据库不可用，或服务端访问令牌加密密钥缺失或格式错误', content },
};
const tokenResponse = z.object({ token: z.string() });
const noStore = { 'Cache-Control': { schema: { type: 'string' as const, enum: ['no-store'] } } };

const listRoute = createRoute({
  method: 'get',
  path: ACCESS_TOKENS_PATH,
  tags: ['access-tokens'],
  security,
  summary: '查看自己的访问令牌',
  responses: {
    200: {
      description: '访问令牌的元数据，含已撤销的令牌',
      headers: noStore,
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
  description: '默认只读。签发时返回明文，同一用户可在任意网页会话中再次查看。',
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
      headers: noStore,
      content: { 'application/json': { schema: tokenResponse.extend({ item: metadata }) } },
    },
    400: { description: '请求格式不合法', content },
    403: { description: '用户已申请删除', content },
    ...secretErrors,
  },
});

const revealRoute = createRoute({
  method: 'post',
  path: `${ACCESS_TOKENS_PATH}/{id}/reveal`,
  tags: ['access-tokens'],
  security,
  summary: '查看自己的访问令牌明文',
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: '访问令牌明文',
      headers: noStore,
      content: { 'application/json': { schema: tokenResponse } },
    },
    400: { description: '令牌 ID 格式不合法', content },
    404: { description: '未找到访问令牌，或令牌已撤销', content },
    409: { description: '旧版访问令牌没有可查看的明文', content },
    ...secretErrors,
    500: { description: '无法解密访问令牌，或出现内部错误', content },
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
    revealable: item.revealable,
  };
}

export function registerAccessTokenRoutes(
  app: OpenAPIHono,
  db: Db | undefined,
  clock: Clock,
  requireLogin: MiddlewareHandler | null,
  configuredEncryptionKey: string | undefined,
): void {
  const encryptionKey = parseAccessTokenEncryptionKey(configuredEncryptionKey);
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
    const created = await issueAccessToken(
      db,
      userId,
      sessionId,
      c.req.valid('json'),
      clock.now(),
      encryptionKey,
    );
    if (!created) return c.json(errorBody('account_deletion_pending', '用户已申请删除'), 403);
    return c.json({ token: created.token, item: serializeMetadata(created.item) }, 201);
  });

  app.openapi(revealRoute, async (c) => {
    if (!db) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { id } = c.req.valid('param');
    const token = await revealAccessToken(db, getAuth(c).userId, id, encryptionKey);
    return c.json({ token }, 200);
  });

  app.openapi(revokeRoute, async (c) => {
    if (!db) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { id } = c.req.valid('param');
    const revoked = await revokeAccessToken(db, getAuth(c).userId, id, clock.now());
    if (!revoked) return c.json(errorBody('not_found', '未找到访问令牌'), 404);
    return c.body(null, 204);
  });
}
