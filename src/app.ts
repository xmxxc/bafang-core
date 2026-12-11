import { createWatchlistService, WatchlistError } from './platform/watchlist';
import { registerWatchlistRoutes } from './routes/watchlist-items';
import {
  createQrLoginService,
  QR_BROWSER_COOKIE,
  QR_TICKET_TTL_MS,
  QR_BROWSER_GRACE_MS,
} from './auth/qr-login';
import type { WeChatNicknameCheck } from './auth/wechat-nickname';
import type { WeChatQrCode } from './auth/wechat-qr';
import { OpenAPIHono } from '@hono/zod-openapi';
import { setCookie, getCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { shanghaiDate, SystemClock, type Clock } from './clock';
import {
  ChineseTradingCalendar,
  HongKongTradingCalendar,
  type SessionCalendar,
  type TradingCalendar,
} from './trading-calendar';
import { type Db, type HealthProbe } from './db';
import { errorBody } from './errors';
import { healthRoute } from './routes/health';
import { registerImportRoutes } from './routes/imports';
import { createImportService } from './platform/imports';
import { fundDetailRoute, fundSearchRoute } from './routes/funds';
import { fundHoldingsRoute } from './routes/holdings';
import { estimateBatchRoute, estimateIntradayRoute } from './routes/estimates';
import { latestNavRoute, navHistoryRoute } from './routes/nav';
import { marketStatusRoute } from './routes/market-status';
import { marketIndicesRoute } from './routes/market-indices';
import {
  marketBreadthRoute,
  marketIndustryFundFlowRoute,
  marketLeadersRoute,
} from './routes/market-board';
import {
  qrStartRoute,
  QrStartRequestSchema,
  qrPollRoute,
  qrConfirmRoute,
  emailCodeRequestRoute,
  emailLoginRoute,
  logoutRoute,
  meRoute,
  nicknameUpdateRoute,
  githubStartRoute,
  githubCallbackRoute,
  wechatLoginRoute,
  loginMethodsRoute,
  emailLinkRequestRoute,
  emailLinkRoute,
  loginMethodDeleteRoute,
  bindCodeGenerateRoute,
  wechatBindCodeRoute,
} from './routes/auth';
import { createFundService } from './market/funds';
import { createHoldingsService } from './market/holdings';
import { createNavService } from './market/nav';
import { createEstimateService } from './market/estimates';
import { marketStatus } from './market/status';
import { createIndexService } from './market/indices';
import { createPublicMarketCollector, createPublicMarketReader } from './market/public-market';
import type { SnapshotStore } from './market/snapshot-store';
import { registerMcp } from './mcp';
import { HttpUpstreamFetcher, UpstreamError, type UpstreamFetcher } from './market/upstream';
import { trackUpstreamHealth, UpstreamHealth } from './market/upstream-health';
import {
  QR_TICKET_CREATE_RATE_LIMIT,
  QR_TICKET_POLL_IP_RATE_LIMIT,
  QR_TICKET_POLL_RATE_LIMIT,
  ANONYMOUS_MARKET_RATE_LIMIT,
  EMAIL_CODE_REQUEST_RATE_LIMIT,
  EMAIL_LOGIN_RATE_LIMIT,
  GITHUB_LOGIN_RATE_LIMIT,
  WECHAT_LOGIN_RATE_LIMIT,
  BIND_CODE_GENERATE_RATE_LIMIT,
  BIND_CODE_SUBMIT_RATE_LIMIT,
  rateLimit,
} from './rate-limit';
import { setSessionCookie } from './auth/cookie';
import type { GitHubLogin } from './auth/github';
import { WeChatCodeInvalidError, type WeChatCode2Session } from './auth/wechat';
import {
  createGitHubLoginService,
  GITHUB_BROWSER_COOKIE,
  GITHUB_STATE_TTL_MS,
} from './auth/github-login';
import { MissingMailer, type Mailer } from './auth/mailer';
import {
  AuthError,
  createAuthService,
  EMAIL_CODE_COOLDOWN_MS,
  type AuthService,
  type SessionInfo,
  type UserPositionsChecker,
} from './auth/service';
import { extractSessionToken, getAuth, requireAuth, SESSION_COOKIE } from './auth/middleware';
import { withLedgerActor } from './platform/actor';
import { ACCESS_TOKENS_PATH, registerAccessTokenRoutes } from './routes/access-tokens';
import { registerAccountLifecycleRoutes } from './routes/account-lifecycle';
import { ChannelError, createChannelService } from './channels/service';
import {
  channelCreateRoute,
  channelDeleteRoute,
  channelListRoute,
  channelOrderRoute,
  channelRenameRoute,
} from './routes/channels';
import {
  positionCalibrateRoute,
  positionCreateRoute,
  positionDeleteRoute,
  positionDetailRoute,
  positionListRoute,
  positionSummaryRoute,
  positionByFundRoute,
} from './routes/positions';
import { PositionError, createPositionService } from './positions/service';
import { summarizePositions, summarizeByFund } from './positions/summary';
import { overviewRoute } from './routes/overview';
import { todayOverview } from './positions/overview';
import { createPlanService, type PlanService } from './platform/plans';
import {
  recurringPlanCreateRoute,
  recurringPlanDeleteRoute,
  recurringPlanListRoute,
  recurringPlanUpdateRoute,
} from './routes/recurring-plans';

import { createTradeService } from './positions/trades';
import {
  tradeCreateRoute,
  tradeListRoute,
  tradeCancelRoute,
  switchCreateRoute,
  switchDetailRoute,
  switchCancelRoute,
} from './routes/trades';
import {
  createSettlementJob,
  type SettlementJob,
  type SettlementSummary,
} from './positions/settlement';

export interface AppDeps {
  db?: HealthProbe;
  /** 身份与登录模块使用的数据库；测试连接真实 PostgreSQL 测试库时传入。 */
  database?: Db;
  /** 持仓判断入口；#16 接入真实持仓表前默认返回 false，测试可替换。 */
  hasUserPositions?: UserPositionsChecker;
  /** 发信适配器；测试时替换为假发信。 */
  mailer?: Mailer;
  /** GitHub OAuth 适配器与固定的登录后跳转配置。 */
  github?: GitHubLogin;
  /** 微信 code2session 适配器；测试时替换为假实现。 */
  wechat?: WeChatCode2Session;
  /** 微信昵称审核适配器。 */
  wechatNickname?: WeChatNicknameCheck;
  /** 小程序码适配器；测试可替换为假图片或假 HTTP 出口。 */
  wechatQr?: WeChatQrCode;
  /** 扫码票据有效毫秒数，默认 5 分钟。 */
  qrTicketTtlMs?: number;
  /** 绑定码 HMAC 密钥；生产环境应显式配置。 */
  bindCodeSecret?: string;
  /** 访问令牌专用加密密钥，由后端配置。 */
  accessTokenEncryptionKey?: string;
  /** 测试替换绑定码随机出口。 */
  bindCodeGenerator?: () => string;
  clock?: Clock;
  tradingCalendar?: TradingCalendar;
  /** 港股交易日历（含半日市）；省略时只按周末判定。 */
  hkTradingCalendar?: SessionCalendar;
  /** 统一上游抓取适配器；测试时整体替换为录制样本。 */
  upstream?: UpstreamFetcher;
  publicMarketStore?: SnapshotStore;
  /** 一次重仓股查询全部上游调用的共同期限（毫秒），默认 45 秒；测试用短期限。 */
  holdingsDeadlineMs?: number;
}

export interface ResolvedDeps {
  db: HealthProbe | undefined;
  database: Db | undefined;
  mailer: Mailer;
  github: GitHubLogin | undefined;
  wechat: WeChatCode2Session | undefined;
  wechatNickname: WeChatNicknameCheck | undefined;
  wechatQr: WeChatQrCode | undefined;
  qrTicketTtlMs: number;
  bindCodeSecret: string | undefined;
  clock: Clock;
  tradingCalendar: TradingCalendar;
  hkTradingCalendar: SessionCalendar;
  upstream: UpstreamFetcher;
}

let bindCodeWarningLogged = false;

export function resolveDeps(deps: AppDeps = {}): ResolvedDeps {
  const configuredBindCodeSecret =
    deps.bindCodeSecret?.trim() || process.env.BIND_CODE_SECRET?.trim();
  const bindCodeSecret =
    configuredBindCodeSecret ||
    (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test'
      ? 'bafang-core-development-bind-code-key'
      : undefined);
  if (!bindCodeSecret && !bindCodeWarningLogged) {
    console.warn(
      '[bafang-core] BIND_CODE_SECRET 未配置，绑定码能力已禁用（仅 development/test 使用开发默认值）',
    );
    bindCodeWarningLogged = true;
  }
  return {
    db: deps.db,
    database: deps.database,
    github: deps.github,
    wechat: deps.wechat,
    wechatNickname: deps.wechatNickname,
    wechatQr: deps.wechatQr,
    qrTicketTtlMs: deps.qrTicketTtlMs ?? QR_TICKET_TTL_MS,
    bindCodeSecret,
    mailer: deps.mailer ?? new MissingMailer(),
    clock: deps.clock ?? new SystemClock(),
    tradingCalendar: deps.tradingCalendar ?? new ChineseTradingCalendar(),
    hkTradingCalendar: deps.hkTradingCalendar ?? new HongKongTradingCalendar(),
    upstream: deps.upstream ?? new HttpUpstreamFetcher(),
  };
}

export type App = OpenAPIHono & {
  recurringPlans: PlanService | null;
  /** 进程内手动补跑交易确认；测试和 CLI 复用同一入口。 */
  settlementJob: SettlementJob | null;
  runSettlement(): Promise<SettlementSummary>;
  refreshPublicMarket: (() => Promise<void>) | null;
};

export function createApp(deps: AppDeps = {}): App {
  const resolved = resolveDeps(deps);
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        const messages = result.error.issues.map((issue) => {
          let message = issue.message?.trim() || '请求参数不合法';
          // Default Zod explanations can contain schema patterns or submitted object keys.
          if (
            issue.code === 'invalid_format' &&
            issue.format === 'regex' &&
            issue.pattern &&
            message.includes(issue.pattern)
          ) {
            message = '格式不合法';
          } else if (issue.code === 'unrecognized_keys') {
            message = '包含不支持的字段';
          }
          const path = issue.path.map(String).join('.');
          return path && (issue.path.length > 1 || result.error.issues.length > 1)
            ? `${path}：${message}`
            : message;
        });
        // Set preserves validation order while removing repeated explanations at the same path.
        const message = [...new Set(messages)].join('；') || '请求参数不合法';
        return c.json(errorBody('validation_error', message), 400);
      }
      return undefined;
    },
  });
  app.openAPIRegistry.registerComponent('securitySchemes', 'SessionCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE,
  });
  app.openAPIRegistry.registerComponent('securitySchemes', 'SessionBearer', {
    type: 'http',
    scheme: 'bearer',
    description: '小程序会话令牌',
  });

  app.openAPIRegistry.registerComponent('securitySchemes', 'QrBrowserCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: QR_BROWSER_COOKIE,
    description: '申请扫码登录票据时设置的临时浏览器凭据',
  });

  const upstreamHealth = new UpstreamHealth(resolved.clock);
  const upstream = trackUpstreamHealth(resolved.upstream, upstreamHealth);

  app.openapi(healthRoute, async (c) => {
    const connected = resolved.db ? await resolved.db.ping() : false;
    if (!connected) {
      return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    }
    return c.json(
      {
        status: 'ok' as const,
        database: { connected: true },
        upstreams: upstreamHealth.snapshot(),
        time: resolved.clock.now().toISOString(),
      },
      200,
    );
  });

  const funds = createFundService({ upstream, clock: resolved.clock });
  const holdings = createHoldingsService({
    upstream,
    clock: resolved.clock,
    calendar: resolved.tradingCalendar,
    deadlineMs: deps.holdingsDeadlineMs,
  });
  const nav = createNavService({
    upstream,
    clock: resolved.clock,
    calendar: resolved.tradingCalendar,
  });
  const estimates = createEstimateService({
    upstream,
    clock: resolved.clock,
    calendar: resolved.tradingCalendar,
    nav,
    funds,
    holdings,
  });
  const positions = resolved.database
    ? createPositionService({
        db: resolved.database,
        funds,
        nav,
        estimates,
        clock: resolved.clock,
        calendar: resolved.tradingCalendar,
      })
    : null;
  const trades = resolved.database
    ? createTradeService({
        db: resolved.database,
        funds,
        clock: resolved.clock,
        calendar: resolved.tradingCalendar,
      })
    : null;
  const settlementJob = resolved.database
    ? createSettlementJob({ db: resolved.database, nav, clock: resolved.clock })
    : null;
  const recurringPlans =
    resolved.database && trades
      ? createPlanService({
          db: resolved.database,
          funds,
          clock: resolved.clock,
          calendar: resolved.tradingCalendar,
          trades,
        })
      : null;
  const marketRateLimit = rateLimit(ANONYMOUS_MARKET_RATE_LIMIT, resolved.clock);
  app.use('/v1/funds/*', marketRateLimit);
  app.use('/v1/market/*', marketRateLimit);

  app.openapi(fundSearchRoute, async (c) => {
    const { q } = c.req.valid('query');
    return c.json({ items: await funds.search(q) }, 200);
  });

  // 先于 /v1/funds/{code} 注册，避免 "estimates" 被当成基金代码。
  app.openapi(estimateBatchRoute, async (c) => {
    const { codes } = c.req.valid('query');
    return c.json(await estimates.batch([...new Set(codes.split(','))]), 200);
  });
  app.openapi(estimateIntradayRoute, async (c) => {
    const { code } = c.req.valid('param');
    try {
      return c.json(await estimates.intraday(code), 200);
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error;
      console.warn('[bafang-core] estimate intraday failed', code, error.kind, error.message);
      return c.json(errorBody('upstream_unavailable', '行情上游暂不可用'), 502);
    }
  });

  app.openapi(fundHoldingsRoute, async (c) => {
    const { code } = c.req.valid('param');
    try {
      const result = await holdings.get(code);
      if (!result) return c.json(errorBody('fund_not_found', '没有有效的基金季报'), 404);
      return c.json(
        {
          reportDate: result.reportDate,
          holdingsSource: result.holdingsSource,
          holdingsFallback: result.holdingsFallback,
          items: result.items.map((item) => ({
            ...item,
            quote: item.quote
              ? {
                  price: item.quote.price,
                  prevClose: item.quote.prevClose,
                  change: item.quote.change,
                  changePercent: item.quote.changePercent,
                  tradeDate: item.quote.tradeDate,
                  quoteTime: item.quote.time.toISOString(),
                }
              : null,
          })),
        },
        200,
      );
    } catch (error) {
      if (error instanceof UpstreamError)
        return c.json(errorBody('upstream_unavailable', '行情上游暂不可用'), 502);
      throw error;
    }
  });

  app.openapi(fundDetailRoute, async (c) => {
    const { code } = c.req.valid('param');
    const fund = await funds.get(code);
    if (!fund) {
      return c.json(errorBody('fund_not_found', `没有代码为 ${code} 的基金`), 404);
    }
    return c.json(
      {
        code: fund.code,
        name: fund.name,
        category: fund.category,
        type: fund.type,
        settlement: fund.settlement,
      },
      200,
    );
  });

  app.openapi(latestNavRoute, async (c) => {
    const { code } = c.req.valid('param');
    const latest = await nav.latest(code);
    if (!latest) {
      return c.json(errorBody('fund_not_found', `没有代码为 ${code} 的基金净值数据`), 404);
    }
    return c.json(latest, 200);
  });

  app.openapi(navHistoryRoute, async (c) => {
    const { code } = c.req.valid('param');
    const { range } = c.req.valid('query');
    const points = await nav.history(code, range);
    if (points === null) {
      return c.json(errorBody('fund_not_found', `没有代码为 ${code} 的基金净值数据`), 404);
    }
    return c.json({ points }, 200);
  });

  app.openapi(marketStatusRoute, async (c) => {
    const now = resolved.clock.now();
    return c.json(
      { status: marketStatus(now, resolved.tradingCalendar), time: now.toISOString() },
      200,
    );
  });

  const indexDeps = {
    upstream,
    clock: resolved.clock,
    calendar: resolved.tradingCalendar,
    hkCalendar: resolved.hkTradingCalendar,
  };
  const indices = createIndexService(indexDeps);
  const publicMarket = createPublicMarketReader(indexDeps, deps.publicMarketStore);
  registerMcp(app, {
    database: resolved.database,
    clock: resolved.clock,
    calendar: resolved.tradingCalendar,
    funds,
    nav,
    estimates,
    holdings,
    indices,
  });
  app.openapi(marketIndicesRoute, async (c) => {
    const now = resolved.clock.now();
    return c.json({ items: await publicMarket.indexItems(now), time: now.toISOString() }, 200);
  });

  app.openapi(marketBreadthRoute, async (c) => {
    return c.json(await publicMarket.breadth(c.req.valid('query').scope), 200);
  });
  app.openapi(marketLeadersRoute, async (c) => {
    return c.json(await publicMarket.leaders(c.req.valid('query').type), 200);
  });
  app.openapi(marketIndustryFundFlowRoute, async (c) => {
    return c.json(await publicMarket.industryFundFlow(), 200);
  });

  const auth: AuthService | null = resolved.database
    ? createAuthService({
        db: resolved.database,
        mailer: resolved.mailer,
        clock: resolved.clock,
        wechatNickname: resolved.wechatNickname,
        hasPositions: deps.hasUserPositions,
        bindCodeSecret: resolved.bindCodeSecret,
        bindCodeGenerator: deps.bindCodeGenerator,
      })
    : null;
  const requireLogin = auth ? requireAuth(auth) : null;
  registerImportRoutes(
    app,
    auth,
    resolved.database
      ? createImportService({
          db: resolved.database,
          funds,
          clock: resolved.clock,
          calendar: resolved.tradingCalendar,
        })
      : null,
  );
  registerAccountLifecycleRoutes(app, resolved.database, resolved.clock, requireLogin);
  registerAccessTokenRoutes(
    app,
    resolved.database,
    resolved.clock,
    requireLogin,
    deps.accessTokenEncryptionKey,
  );
  const channels = resolved.database ? createChannelService(resolved.database) : null;

  app.use('/v1/recurring-plans/*', async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(recurringPlanListRoute, async (c) => {
    if (!recurringPlans) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await recurringPlans.list(getAuth(c).userId) }, 200);
  });
  app.openapi(recurringPlanCreateRoute, async (c) => {
    if (!recurringPlans) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await recurringPlans.create(getAuth(c).userId, c.req.valid('json')), 201);
  });
  app.openapi(recurringPlanUpdateRoute, async (c) => {
    if (!recurringPlans) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(
      await recurringPlans.update(getAuth(c).userId, c.req.valid('param').id, c.req.valid('json')),
      200,
    );
  });
  app.openapi(recurringPlanDeleteRoute, async (c) => {
    if (!recurringPlans) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await recurringPlans.remove(getAuth(c).userId, c.req.valid('param').id);
    return c.body(null, 204);
  });

  app.use('/v1/overview', async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(overviewRoute, async (c) => {
    if (!positions || !channels)
      return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const asOf = resolved.clock.now();
    const { channelId } = c.req.valid('query');
    return c.json(
      await todayOverview(
        { positions, channels, funds, indices, clock: resolved.clock },
        getAuth(c).userId,
        channelId,
        asOf,
      ),
      200,
    );
  });

  registerWatchlistRoutes(
    app,
    resolved.database
      ? createWatchlistService({ db: resolved.database, nav, indices, clock: resolved.clock })
      : null,
    requireLogin,
  );

  app.use('/v1/channels/*', async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(channelListRoute, async (c) => {
    if (!channels) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await channels.list(getAuth(c).userId) }, 200);
  });
  app.openapi(channelCreateRoute, async (c) => {
    if (!channels) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await channels.create(getAuth(c).userId, c.req.valid('json').name), 201);
  });
  app.openapi(channelOrderRoute, async (c) => {
    if (!channels) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(
      { items: await channels.reorder(getAuth(c).userId, c.req.valid('json').channelIds) },
      200,
    );
  });
  app.openapi(channelRenameRoute, async (c) => {
    if (!channels) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(
      await channels.rename(getAuth(c).userId, c.req.valid('param').id, c.req.valid('json').name),
      200,
    );
  });
  app.openapi(channelDeleteRoute, async (c) => {
    if (!channels) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await channels.delete(getAuth(c).userId, c.req.valid('param').id);
    return c.body(null, 204);
  });

  app.use('/v1/positions/*', async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(positionListRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { channelId, includeCleared } = c.req.valid('query');
    return c.json(
      { items: await positions.list(getAuth(c).userId, channelId, includeCleared === 'true') },
      200,
    );
  });
  // 固定路径先于 /{id} 注册，避免被当成持仓 UUID。
  app.openapi(positionSummaryRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const items = await positions.list(getAuth(c).userId, c.req.valid('query').channelId, true);
    return c.json(summarizePositions(items, shanghaiDate(resolved.clock.now())), 200);
  });
  app.openapi(positionByFundRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const items = await positions.list(getAuth(c).userId, c.req.valid('query').channelId, true);
    return c.json({ items: summarizeByFund(items, shanghaiDate(resolved.clock.now())) }, 200);
  });
  app.openapi(positionDetailRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await positions.get(getAuth(c).userId, c.req.valid('param').id), 200);
  });
  app.openapi(positionCreateRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await positions.create(getAuth(c).userId, c.req.valid('json')), 201);
  });
  app.openapi(positionCalibrateRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(
      await positions.calibrate(getAuth(c).userId, c.req.valid('param').id, c.req.valid('json')),
      200,
    );
  });
  app.openapi(positionDeleteRoute, async (c) => {
    if (!positions) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    await positions.delete(getAuth(c).userId, c.req.valid('param').id);
    return c.body(null, 204);
  });

  app.use('/v1/switches/*', async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(switchCreateRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { device, userId } = getAuth(c);
    const result = await withLedgerActor({ kind: device, id: null, name: null }, () =>
      trades.createSwitch(userId, c.req.valid('param').id, c.req.valid('json')),
    );
    return c.json(result, 201);
  });
  app.openapi(switchDetailRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await trades.getSwitch(getAuth(c).userId, c.req.valid('param').switchId), 200);
  });
  app.openapi(switchCancelRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { switchId, tradeId } = c.req.valid('param');
    await trades.cancelSwitch(getAuth(c).userId, switchId, tradeId);
    return c.body(null, 204);
  });

  app.openapi(tradeCreateRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { device, userId } = getAuth(c);
    const result = await withLedgerActor({ kind: device, id: null, name: null }, () =>
      trades.create(userId, c.req.valid('param').id, c.req.valid('json')),
    );
    return c.json(result, 201);
  });
  app.openapi(tradeListRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await trades.list(getAuth(c).userId, c.req.valid('param').id) }, 200);
  });
  app.openapi(tradeCancelRoute, async (c) => {
    if (!trades) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { id, tradeId } = c.req.valid('param');
    await trades.cancel(getAuth(c).userId, id, tradeId);
    return c.body(null, 204);
  });

  app.use('/v1/auth/email/request', rateLimit(EMAIL_CODE_REQUEST_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/email/login', rateLimit(EMAIL_LOGIN_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/email/link/request', rateLimit(EMAIL_CODE_REQUEST_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/email/link', rateLimit(EMAIL_LOGIN_RATE_LIMIT, resolved.clock));

  app.openapi(emailCodeRequestRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { email } = c.req.valid('json');
    await auth.requestCode(email);
    return c.json({ retryAfterSeconds: EMAIL_CODE_COOLDOWN_MS / 1000 }, 200);
  });

  app.openapi(emailLoginRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { email, code, device } = c.req.valid('json');
    const result = await auth.loginWithEmail(email, code, device);
    if (device === 'web') {
      setSessionCookie(c, result.token, result.expiresAt);
    }
    return c.json(
      {
        user: { id: result.userId },
        session: { device: result.device, expiresAt: result.expiresAt.toISOString() },
        token: device === 'miniprogram' ? result.token : null,
      },
      200,
    );
  });

  if (requireLogin) {
    app.use('/v1/auth/email/link/request', requireLogin);
    app.use('/v1/auth/email/link', requireLogin);
  }
  app.openapi(emailLinkRequestRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { email } = (await c.req.json()) as { email: string };
    await auth.requestCode(email, 'link');
    return c.json({ retryAfterSeconds: EMAIL_CODE_COOLDOWN_MS / 1000 }, 200);
  });
  app.openapi(emailLinkRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { email, code } = (await c.req.json()) as { email: string; code: string };
    const linked = await auth.associateEmail(getAuth(c).userId, email, code);
    return c.json({ type: linked.type, externalId: linked.externalId }, 200);
  });

  const qr = resolved.database
    ? createQrLoginService({
        db: resolved.database,
        clock: resolved.clock,
        qr: resolved.wechatQr,
        ttlMs: resolved.qrTicketTtlMs,
      })
    : null;
  // Keep the legacy unconfigured response for unknown tickets when the official adapter is absent.
  const canContinueQrLogin = async (ticketId: string) =>
    Boolean(resolved.wechatQr ?? (await qr?.hasTicket(ticketId)));
  app.use('/v1/auth/wechat/qr*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  });
  app.use('/v1/auth/wechat/qr', rateLimit(QR_TICKET_CREATE_RATE_LIMIT, resolved.clock));
  app.openapi(qrStartRoute, async (c) => {
    // Legacy requests omit JSON and start the official flow. An empty body is valid.
    const contentType = c.req.header('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    const body = contentType === 'application/json' ? await c.req.text() : '';
    let options: unknown = {};
    if (body !== '') {
      try {
        options = JSON.parse(body);
      } catch {
        return c.json(errorBody('validation_error', '请求格式不合法'), 400);
      }
    }
    const parsed = QrStartRequestSchema.safeParse(options);
    if (!parsed.success) return c.json(errorBody('validation_error', '二维码模式不合法'), 400);
    const { mode } = parsed.data;
    if (!mode && !resolved.wechatQr)
      return c.json(errorBody('wechat_not_configured', '微信登录未配置'), 503);
    if (!qr) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const result = await qr.start(mode);
    setCookie(c, QR_BROWSER_COOKIE, result.browser, {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: (resolved.qrTicketTtlMs + QR_BROWSER_GRACE_MS) / 1000,
      expires: new Date(result.expiresAt.getTime() + QR_BROWSER_GRACE_MS),
    });
    return c.json(
      { ticketId: result.ticketId, expiresAt: result.expiresAt.toISOString(), image: result.image },
      201,
    );
  });
  app.use('/v1/auth/wechat/qr/:ticketId', rateLimit(QR_TICKET_POLL_IP_RATE_LIMIT, resolved.clock));
  app.use(
    '/v1/auth/wechat/qr/:ticketId',
    rateLimit(QR_TICKET_POLL_RATE_LIMIT, resolved.clock, (c) => c.req.param('ticketId')!),
  );
  app.openapi(qrPollRoute, async (c) => {
    const { ticketId } = c.req.valid('param');
    if (!(await canContinueQrLogin(ticketId)))
      return c.json(errorBody('wechat_not_configured', '微信登录未配置'), 503);
    if (!qr) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const result = await qr.poll(ticketId, getCookie(c, QR_BROWSER_COOKIE));
    if (result.status !== 'confirmed') return c.json(result, 200);
    setSessionCookie(c, result.token, result.expiresAt);
    return c.json(
      {
        status: 'confirmed' as const,
        user: { id: result.userId },
        session: { device: 'web' as const, expiresAt: result.expiresAt.toISOString() },
        token: null,
      },
      200,
    );
  });

  app.use(
    '/v1/auth/wechat/qr/:ticketId/confirm',
    rateLimit(WECHAT_LOGIN_RATE_LIMIT, resolved.clock),
  );
  app.openapi(qrConfirmRoute, async (c) => {
    const { ticketId } = c.req.valid('param');
    if (!(await canContinueQrLogin(ticketId)))
      return c.json(errorBody('wechat_not_configured', '微信登录未配置'), 503);
    if (!qr || !auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const header = c.req.header('Authorization');
    const session = header?.startsWith('Bearer ')
      ? await auth.authenticate(header.slice(7).trim())
      : null;
    if (!session) return c.json(errorBody('unauthorized', '需要有效的小程序 Bearer 会话'), 401);
    if (session.device !== 'miniprogram')
      return c.json(errorBody('qr_miniprogram_required', '需要小程序会话'), 403);
    return c.json(await qr.confirm(ticketId, session), 200);
  });

  app.use('/v1/auth/wechat/login', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/v1/auth/wechat/bind', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/v1/auth/bind-code', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('/v1/auth/wechat/login', rateLimit(WECHAT_LOGIN_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/bind-code', rateLimit(BIND_CODE_GENERATE_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/wechat/bind', rateLimit(BIND_CODE_SUBMIT_RATE_LIMIT, resolved.clock));
  app.openapi(wechatLoginRoute, async (c) => {
    if (!resolved.wechat) return c.json(errorBody('wechat_not_configured', '微信登录未配置'), 503);
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { code } = c.req.valid('json');
    let openid: string;
    try {
      openid = await resolved.wechat.openid(code);
    } catch (error) {
      // 不传播微信响应、请求 URL、code、AppSecret 或 session_key。
      if (error instanceof WeChatCodeInvalidError)
        throw new AuthError('wechat_code_invalid', '微信登录凭据无效，请重新登录', 400);
      throw new AuthError('wechat_unavailable', '微信登录暂不可用，请稍后重试', 502);
    }
    const result = await auth.loginWithWeChatOpenId(openid);
    return c.json(
      {
        user: { id: result.userId },
        session: { device: 'miniprogram' as const, expiresAt: result.expiresAt.toISOString() },
        token: result.token,
      },
      200,
    );
  });

  if (requireLogin) app.use('/v1/auth/bind-code', requireLogin);
  app.openapi(bindCodeGenerateRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    if (!resolved.bindCodeSecret)
      return c.json(errorBody('bind_code_not_configured', '绑定码功能未配置'), 503);
    if (getAuth(c).device !== 'web') {
      return c.json(errorBody('bind_code_web_required', '生成绑定码需要网页会话'), 403);
    }
    const result = await auth.generateBindCode(getAuth(c).userId);
    return c.json({ code: result.code, expiresAt: result.expiresAt.toISOString() }, 201);
  });

  app.openapi(wechatBindCodeRoute, async (c) => {
    if (!resolved.wechat) return c.json(errorBody('wechat_not_configured', '微信登录未配置'), 503);
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    if (!resolved.bindCodeSecret)
      return c.json(errorBody('bind_code_not_configured', '绑定码功能未配置'), 503);
    const body = c.req.valid('json');
    let openid: string;
    try {
      openid = await resolved.wechat.openid(body.code ?? body.wechatCode!);
    } catch (error) {
      if (error instanceof WeChatCodeInvalidError)
        throw new AuthError('wechat_code_invalid', '微信登录凭据无效，请重新登录', 400);
      throw new AuthError('wechat_unavailable', '微信登录暂不可用，请稍后重试', 502);
    }
    const result = await auth.bindWeChatCode(body.bindCode, openid);
    return c.json(
      {
        user: { id: result.userId },
        session: { device: 'miniprogram' as const, expiresAt: result.expiresAt.toISOString() },
        token: result.token,
      },
      200,
    );
  });

  const github =
    resolved.github && resolved.database && auth
      ? createGitHubLoginService({
          db: resolved.database,
          clock: resolved.clock,
          oauth: resolved.github.oauth,
          auth,
        })
      : null;
  app.use('/v1/auth/github*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  });
  app.use('/v1/auth/github', rateLimit(GITHUB_LOGIN_RATE_LIMIT, resolved.clock));
  app.use('/v1/auth/github/callback', rateLimit(GITHUB_LOGIN_RATE_LIMIT, resolved.clock));
  app.openapi(githubStartRoute, async (c) => {
    if (!resolved.github)
      return c.json(errorBody('github_not_configured', 'GitHub 登录未配置'), 503);
    if (!github || !auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { intent } = c.req.valid('query');
    let session: SessionInfo | null = null;
    if (intent === 'link') {
      const token = extractSessionToken(c);
      session = token ? await auth.authenticate(token) : null;
      if (!session) return c.json(errorBody('unauthorized', '关联登录方式需要先登录'), 401);
    }
    const result = await github.start(intent, session ?? undefined);
    setCookie(c, GITHUB_BROWSER_COOKIE, result.browser, {
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: GITHUB_STATE_TTL_MS / 1000,
    });
    return c.redirect(result.url, 302);
  });
  app.openapi(githubCallbackRoute, async (c) => {
    if (!resolved.github)
      return c.json(errorBody('github_not_configured', 'GitHub 登录未配置'), 503);
    if (!github || !auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { state, code, error } = c.req.valid('query');
    const browser = getCookie(c, GITHUB_BROWSER_COOKIE);
    deleteCookie(c, GITHUB_BROWSER_COOKIE, { path: '/', secure: true });
    const token = extractSessionToken(c);
    const session = token ? await auth.authenticate(token) : null;
    const result = await github.callback(state, browser, code, error, session);
    if (result.kind === 'login') setSessionCookie(c, result.token, result.expiresAt);
    return c.redirect(resolved.github.redirectUrl, 302);
  });

  if (requireLogin) {
    app.use('/v1/auth/logout', requireLogin);
    app.use('/v1/me', requireLogin);
    app.use('/v1/me/login-methods', requireLogin);
    app.use('/v1/me/login-methods/*', requireLogin);
  }

  app.openapi(logoutRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { sessionId } = getAuth(c);
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
    await auth.logout(sessionId);
    return c.body(null, 204);
  });

  app.openapi(meRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json(await auth.me(getAuth(c).userId), 200);
  });

  app.use(nicknameUpdateRoute.path, async (c, next) => {
    if (!requireLogin) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return requireLogin(c, next);
  });
  app.openapi(nicknameUpdateRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const { nickname } = c.req.valid('json');
    return c.json({ user: await auth.updateNickname(getAuth(c), nickname) }, 200);
  });

  app.openapi(loginMethodsRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    return c.json({ items: await auth.listLoginMethods(getAuth(c).userId) }, 200);
  });

  app.openapi(loginMethodDeleteRoute, async (c) => {
    if (!auth) return c.json(errorBody('database_unavailable', '数据库不可用'), 503);
    const type = c.req.param('type') as 'email' | 'github' | 'wechat';
    await auth.unlinkLoginMethod(getAuth(c).userId, type);
    return c.body(null, 204);
  });

  app.notFound((c) => c.json(errorBody('not_found', `未找到 ${c.req.path}`), 404));

  app.onError((err, c) => {
    if (err instanceof HTTPException && (err.status === 400 || err.status === 415)) {
      return c.json(errorBody('validation_error', '请求格式不合法'), 400);
    }
    if (err instanceof WatchlistError) return c.json(errorBody(err.code, err.message), err.status);
    if (err instanceof AuthError || err instanceof ChannelError || err instanceof PositionError) {
      return c.json(errorBody(err.code, err.message), err.status);
    }
    if (c.req.path === nicknameUpdateRoute.path) {
      console.error('[bafang-core] nickname update failed');
      return c.json(errorBody('internal_error', '内部错误'), 500);
    }
    if (c.req.path === ACCESS_TOKENS_PATH || c.req.path.startsWith(`${ACCESS_TOKENS_PATH}/`)) {
      console.error('[bafang-core] access token management failed');
      return c.json(errorBody('internal_error', '内部错误'), 500);
    }
    if (err instanceof UpstreamError) {
      console.warn('[bafang-core] upstream failure', err.kind, err.status ?? '', err.message);
      return c.json(errorBody('upstream_unavailable', '行情上游暂不可用，请稍后再试'), 502);
    }
    if (c.req.path.startsWith('/v1/me/imports/')) {
      console.error('[bafang-core] Studio import failed', err.name);
      return c.json(errorBody('internal_error', '内部错误'), 500);
    }
    console.error('[bafang-core] unhandled error', err);
    return c.json(errorBody('internal_error', '内部错误'), 500);
  });

  app.doc31('/v1/openapi', {
    openapi: '3.1.0',
    info: {
      title: 'bafang-core',
      version: '0.1.0',
      description:
        '八方来财后端：行情聚合、用户与登录方式、Agent、MCP。本 OpenAPI 文档由请求/响应 schema 自动生成。',
    },
  });

  const runtime = app as App;
  runtime.recurringPlans = recurringPlans;
  runtime.refreshPublicMarket = deps.publicMarketStore
    ? createPublicMarketCollector(
        indexDeps,
        deps.upstream
          ? upstream
          : trackUpstreamHealth(new HttpUpstreamFetcher({ retries: 0 }), upstreamHealth),
        deps.publicMarketStore,
      )
    : null;
  runtime.settlementJob = settlementJob;
  runtime.runSettlement = () =>
    settlementJob?.run() ?? Promise.resolve({ confirmed: 0, pending: 0, failed: 0, failures: [] });
  return runtime;
}
