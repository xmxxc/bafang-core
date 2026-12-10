import { createRoute, z } from '@hono/zod-openapi';
import { ErrorResponseSchema } from '../errors';
import { createPlanSchema, planSchema, updatePlanSchema } from '../platform/plan-schema';

const path = '/v1/recurring-plans';
const security: Record<string, string[]>[] = [{ SessionCookie: [] }, { SessionBearer: [] }];
const tags = ['recurring-plans'];
const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const params = z.object({ id: z.uuid().toLowerCase() });
const success = { 'application/json': { schema: planSchema } };
const commonErrors = {
  401: { description: '会话无效', content: errorContent },
  500: { description: '内部错误', content: errorContent },
  503: { description: '数据库不可用', content: errorContent },
};
const mutationErrors = {
  ...commonErrors,
  400: { description: '参数或计划频率不合法', content: errorContent },
  404: { description: '计划、渠道或基金不存在', content: errorContent },
  502: { description: '基金规则上游不可用', content: errorContent },
};

export const recurringPlanListRoute = createRoute({
  method: 'get',
  path,
  security,
  tags,
  summary: '查看自己的定投计划',
  responses: {
    ...commonErrors,
    200: {
      description: '计划列表',
      content: { 'application/json': { schema: z.object({ items: z.array(planSchema) }) } },
    },
  },
});

export const recurringPlanCreateRoute = createRoute({
  method: 'post',
  path,
  security,
  tags,
  summary: '新建定投计划',
  description: '按上海日历生成在途买入记录。当天以前的计划周期不补录。',
  request: {
    body: { required: true, content: { 'application/json': { schema: createPlanSchema } } },
  },
  responses: { ...mutationErrors, 201: { description: '已创建', content: success } },
});

export const recurringPlanUpdateRoute = createRoute({
  method: 'put',
  path: `${path}/{id}`,
  security,
  tags,
  summary: '更新、暂停或恢复定投计划',
  description:
    '只更新提供的字段。修改或恢复从上海当日及开始日期中较晚的一天计算新周期；已执行周期不会重复生成。改为每周或每月时需要提供对应日期，改为每日时自动清空日期。',
  request: {
    params,
    body: { required: true, content: { 'application/json': { schema: updatePlanSchema } } },
  },
  responses: { ...mutationErrors, 200: { description: '已更新', content: success } },
});

export const recurringPlanDeleteRoute = createRoute({
  method: 'delete',
  path: `${path}/{id}`,
  security,
  tags,
  summary: '删除自己的定投计划',
  description: '保留此前生成的交易与交易来源。',
  request: { params },
  responses: {
    ...commonErrors,
    400: mutationErrors[400],
    404: { description: '计划不存在', content: errorContent },
    204: { description: '已删除' },
  },
});
