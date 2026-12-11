import { createRoute, z } from '@hono/zod-openapi';
import { ErrorResponseSchema } from '../errors';
import { EXCHANGES } from '../market/board-data';

const ExchangeSchema = z.enum(EXCHANGES);
const ScopeSchema = z.enum(['all', ...EXCHANGES]);
const LeaderTypeSchema = z.enum(['industry', 'stock']);
const count = z.number().int().nonnegative();
const stockSource = z.literal('tencent').openapi({ description: '腾讯财经，股票名册来自新浪财经' });
const metadata = {
  tradeDate: z.string().date().openapi({ description: '北京时间下的行情交易日' }),
  quoteTime: z.string().datetime().nullable().openapi({
    description:
      '纳入计算的行情中可核实的最新上游时刻；只知道交易日时为 null，跨页数据可能存在时间差',
  }),
  time: z.string().datetime().openapi({ description: 'Core 响应时间' }),
  excluded: count.openapi({
    description:
      '股票为本范围 A 股名册中缺有效报价的家数，行业为原始报表中缺有效指标、重复或冲突而未纳入的行数',
  }),
};

export const MarketBreadthSchema = z
  .object({
    ...metadata,
    source: stockSource,
    scope: ScopeSchema,
    up: count,
    down: count,
    flat: count,
    total: count.openapi({ description: '有有效行情的 A 股家数，等于 up + down + flat' }),
  })
  .openapi('MarketBreadth');

const LeaderSchema = z.object({
  code: z.string().openapi({ description: '六位证券代码或东方财富行业板块代码' }),
  name: z.string(),
  changePercent: z
    .number()
    .openapi({ description: '带符号的涨跌幅，以百分比计，例如 1.25 代表 +1.25%' }),
});

const StockLeaderSchema = LeaderSchema.extend({ exchange: ExchangeSchema }).openapi('StockLeader');
const IndustryLeaderSchema = LeaderSchema.openapi('IndustryLeader');
export const MarketLeadersSchema = z
  .discriminatedUnion('type', [
    z
      .object({
        ...metadata,
        source: z.literal('eastmoney'),
        type: z.literal('industry'),
        gainers: z.array(IndustryLeaderSchema).max(3),
        losers: z.array(IndustryLeaderSchema).max(3),
      })
      .openapi('MarketIndustryLeaders'),
    z
      .object({
        ...metadata,
        source: stockSource,
        type: z.literal('stock'),
        gainers: z.array(StockLeaderSchema).max(3),
        losers: z.array(StockLeaderSchema).max(3),
      })
      .openapi('MarketStockLeaders'),
  ])
  .openapi('MarketLeaders');

const FlowItemSchema = z
  .object({
    code: z.string().openapi({ description: '东方财富行业板块代码' }),
    name: z.string(),
    netInflowYuan: z.number().openapi({
      description: '当日累计主力净额，人民币元。正为净流入，负为净流出',
    }),
  })
  .openapi('IndustryFundFlowItem');

export const MarketIndustryFundFlowSchema = z
  .object({
    ...metadata,
    source: z.literal('eastmoney'),
    inflows: z.array(FlowItemSchema).max(3),
    outflows: z.array(FlowItemSchema).max(3),
  })
  .openapi('MarketIndustryFundFlow');

const errorContent = { 'application/json': { schema: ErrorResponseSchema } };
const failures = {
  400: { description: '查询参数无效', content: errorContent },
  429: {
    description: '行情接口共享每客户端 IP 每分钟 60 次；Retry-After 为重试等待秒数',
    headers: { 'Retry-After': { schema: { type: 'integer' as const } } },
    content: errorContent,
  },
  500: { description: '内部错误', content: errorContent },
  502: { description: '本模块行情不可用、不完整或交易日无法核实', content: errorContent },
};
const common =
  '匿名可用。读取后台保存的最近有效快照，交易日和行情时刻以原报价为准。快照缺失或暂不可读取时返回 502。';

export const marketBreadthRoute = createRoute({
  method: 'get',
  path: '/v1/market/breadth',
  tags: ['market'],
  summary: 'A 股上涨、下跌、平盘家数',
  description:
    common +
    '按最新价与昨收的差统计，涵盖沪、深、北 A 股。排除无成交、缺有效现价/昨收/涨跌幅的股票。全市场统计须集齐三所数据。',
  request: { query: z.object({ scope: ScopeSchema.default('all') }).strict() },
  responses: {
    ...failures,
    200: {
      description: '行情家数',
      content: { 'application/json': { schema: MarketBreadthSchema } },
    },
  },
});

export const marketLeadersRoute = createRoute({
  method: 'get',
  path: '/v1/market/leaders',
  tags: ['market'],
  summary: '市场领涨与领跌',
  description:
    common +
    '行业为东方财富行业板块，个股覆盖沪深北 A 股。只对正涨跌幅及负涨跌幅各取最多三条，并列按证券代码。某方向无数据时可返回空数组。',
  request: { query: z.object({ type: LeaderTypeSchema.default('industry') }).strict() },
  responses: {
    ...failures,
    200: {
      description: '上涨与下跌排行榜',
      content: { 'application/json': { schema: MarketLeadersSchema } },
    },
  },
});

export const marketIndustryFundFlowRoute = createRoute({
  method: 'get',
  path: '/v1/market/industry-fund-flow',
  tags: ['market'],
  summary: '行业主力净流入与净流出前三',
  description:
    common +
    '按东方财富行业板块统计，覆盖范围由来源的行业板块和资金模型决定。主力净额为超大单及大单的净额合计，单位人民币元。正额降序、负额升序，各取最多三条，零不入榜。',
  request: { query: z.object({}).strict() },
  responses: {
    ...failures,
    200: {
      description: '行业资金流排行榜',
      content: { 'application/json': { schema: MarketIndustryFundFlowSchema } },
    },
  },
});
