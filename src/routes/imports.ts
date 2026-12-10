import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie } from 'hono/cookie';
import { AUTH_CONTEXT_KEY, getAuth, SESSION_COOKIE } from '../auth/middleware';
import type { AuthService } from '../auth/service';
import { errorBody, ErrorResponseSchema } from '../errors';
import type { ImportService } from '../platform/imports';
import {
  importBatchId,
  importCommit,
  importEnvelope,
  importReport,
} from '../platform/import-schema';

const error = { 'application/json': { schema: ErrorResponseSchema } };
const responses = {
  200: { description: '导入报告', content: { 'application/json': { schema: importReport } } },
  400: { description: '请求格式或大小不合法', content: error },
  401: { description: '需要有效的网页会话', content: error },
  404: { description: '没有该批次的预览', content: error },
  409: { description: '批次内容与预览不一致或预览需要刷新', content: error },
  500: { description: '内部错误', content: error },
  503: { description: '数据库不可用', content: error },
};
const common = { tags: ['imports'], security: [{ SessionCookie: [] }], responses };

const previewRoute = createRoute({
  ...common,
  method: 'post',
  path: '/v1/me/imports/preview',
  summary: '预览 Studio 本地数据导入',
  request: {
    body: { required: true, content: { 'application/json': { schema: importEnvelope } } },
  },
});
const commitRoute = createRoute({
  ...common,
  method: 'post',
  path: '/v1/me/imports/commit',
  summary: '提交已预览的 Studio 导入批次',
  request: { body: { required: true, content: { 'application/json': { schema: importCommit } } } },
});
const reportRoute = createRoute({
  ...common,
  method: 'get',
  path: '/v1/me/imports/{batchId}',
  summary: '读取网页会话所属用户的导入报告',
  request: { params: z.object({ batchId: importBatchId }) },
});

export function registerImportRoutes(
  app: OpenAPIHono,
  auth: AuthService | null,
  service: ImportService | null,
) {
  const requireStudioSession: MiddlewareHandler = async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!auth || !service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    if (c.req.method === 'POST') {
      const fetchSite = c.req.header('Sec-Fetch-Site');
      if (fetchSite === 'cross-site') {
        return c.json(errorBody('unauthorized', '需要同站网页会话'), 401);
      }
      const mime = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
      if (mime !== 'application/json') {
        return c.json(errorBody('validation_error', '需要 application/json 请求'), 400);
      }
    }
    const token = getCookie(c, SESSION_COOKIE);
    const session = token ? await auth.authenticate(token) : null;
    if (!session || session.device !== 'web') {
      return c.json(errorBody('unauthorized', '需要有效的网页会话'), 401);
    }
    c.set(AUTH_CONTEXT_KEY, session);
    await next();
  };
  app.use('/v1/me/imports/*', requireStudioSession);
  app.use(
    '/v1/me/imports/*',
    bodyLimit({
      maxSize: 128 * 1024,
      onError: (c) => c.json(errorBody('validation_error', '请求过大'), 400),
    }),
  );

  app.openapi(previewRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await service.preview(getAuth(c), c.req.valid('json')), 200);
  });
  app.openapi(commitRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { digest, ...input } = c.req.valid('json');
    return c.json(await service.commit(getAuth(c), input, digest), 200);
  });
  app.openapi(reportRoute, async (c) => {
    if (!service) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await service.report(getAuth(c), c.req.valid('param').batchId), 200);
  });
}
