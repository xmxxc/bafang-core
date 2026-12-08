import { createRoute, z } from '@hono/zod-openapi';
import { ErrorResponseSchema } from '../errors';
import { FundCodeSchema } from './funds';

const security: Record<string, string[]>[] = [{ SessionCookie: [] }, { SessionBearer: [] }];
const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const errors = {
  400: { description: '基金代码不合法', content: errorContent },
  401: { description: '未登录或会话已失效', content: errorContent },
  500: { description: '内部错误', content: errorContent },
  503: { description: '数据库不可用', content: errorContent },
};
const params = z.object({ code: FundCodeSchema });
export const watchlistListRoute = createRoute({
  method: 'get',
  path: '/v1/watchlist',
  tags: ['watchlist'],
  security,
  summary: '查看自己的自选基金',
  description: '与持仓独立，按加入时间升序排列，同一时间按基金代码升序排列。',
  responses: {
    200: {
      description: '自选基金列表',
      content: {
        'application/json': {
          schema: z.object({ items: z.array(z.object({ code: FundCodeSchema })) }),
        },
      },
    },
    ...errors,
  },
});
export const watchlistPutRoute = createRoute({
  method: 'put',
  path: '/v1/watchlist/{code}',
  tags: ['watchlist'],
  security,
  summary: '加入自选基金',
  description:
    '按六位基金代码幂等加入，不要求持仓；重复加入保留原顺序。代码格式有效即可加入，不查询基金是否存在。',
  request: { params },
  responses: { 204: { description: '已加入' }, ...errors },
});
export const watchlistDeleteRoute = createRoute({
  method: 'delete',
  path: '/v1/watchlist/{code}',
  tags: ['watchlist'],
  security,
  summary: '移除自选基金',
  description: '幂等移除，未加入时也成功。',
  request: { params },
  responses: { 204: { description: '已移除' }, ...errors },
});

const groupSchema = z
  .object({ id: z.uuid(), name: z.string(), codes: z.array(FundCodeSchema) })
  .openapi('WatchlistGroup');
const groupName = z.string().trim().min(1).max(100);
const groupCodes = z.array(FundCodeSchema).max(500);
const groupParams = z.object({ id: z.uuid().toLowerCase() });
const groupBody = z.object({ name: groupName, codes: groupCodes });
const groupContent = { 'application/json': { schema: groupSchema } };
const groupErrors = { ...errors, 404: { description: '分组不存在', content: errorContent } };
export const watchlistGroupsListRoute = createRoute({
  method: 'get',
  path: '/v1/watchlist/groups',
  tags: ['watchlist'],
  security,
  summary: '查看自选分组',
  description: '按创建时间及 id 排序；成员按首次出现的顺序排列。',
  responses: {
    200: {
      description: '分组列表',
      content: { 'application/json': { schema: z.object({ items: z.array(groupSchema) }) } },
    },
    ...errors,
  },
});
export const watchlistGroupsCreateRoute = createRoute({
  method: 'post',
  path: '/v1/watchlist/groups',
  tags: ['watchlist'],
  security,
  summary: '创建自选分组',
  request: {
    body: {
      required: true,
      content: {
        'application/json': { schema: z.object({ name: groupName, codes: groupCodes.optional() }) },
      },
    },
  },
  responses: { 201: { description: '已创建', content: groupContent }, ...errors },
});
export const watchlistGroupsPutRoute = createRoute({
  method: 'put',
  path: '/v1/watchlist/groups/{id}',
  tags: ['watchlist'],
  security,
  summary: '完整替换自选分组',
  request: {
    params: groupParams,
    body: { required: true, content: { 'application/json': { schema: groupBody } } },
  },
  responses: { 200: { description: '已替换', content: groupContent }, ...groupErrors },
});
export const watchlistGroupsDeleteRoute = createRoute({
  method: 'delete',
  path: '/v1/watchlist/groups/{id}',
  tags: ['watchlist'],
  security,
  summary: '删除自选分组',
  request: { params: groupParams },
  responses: { 204: { description: '已删除' }, ...groupErrors },
});
