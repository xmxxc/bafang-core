import { serve } from '@hono/node-server';
import { installShutdownHandlers } from './shutdown';
import { createApp } from './app';
import { SystemClock } from './clock';
import { startPublicMarketScheduler } from './market/public-market';
import { createRedisSnapshotStore } from './market/redis-snapshots';
import { createDb, createHealthProbe, createPool } from './db';
import { loadConfig, parseSettlementRunMinutes, toDbConfig } from './config';
import { loadHongKongTradingCalendar, loadTradingCalendar } from './trading-calendar';
import { createMailer } from './auth/mailer';
import { createGitHubLogin } from './auth/github';
import { createWeChatAccessToken } from './auth/wechat-access-token';
import { createWeChatNicknameCheck } from './auth/wechat-nickname';
import { createWeChatQrCode } from './auth/wechat-qr';
import { createWeChatLogin } from './auth/wechat';
import { startSettlementScheduler } from './positions/settlement';
import { startRecurringPlanScheduler } from './platform/plans';
import { startPatAuditCleanup } from './platform/tokens';
import { startAccountDeletionScheduler } from './platform/account-lifecycle';

const config = loadConfig();
const wechatAccessToken = createWeChatAccessToken(config);
const pool = createPool(toDbConfig(config));
const database = createDb(pool);
const tradingCalendar = await loadTradingCalendar(pool);
const hkTradingCalendar = await loadHongKongTradingCalendar(pool);
const marketStore = config.MARKET_REDIS_URL
  ? createRedisSnapshotStore(config.MARKET_REDIS_URL)
  : undefined;
const clock = new SystemClock();
const app = createApp({
  clock,
  publicMarketStore: marketStore,
  db: createHealthProbe(pool),
  database,
  mailer: createMailer(config),
  github: createGitHubLogin(config),
  wechat: createWeChatLogin(config),
  wechatQr: createWeChatQrCode(config, wechatAccessToken),
  wechatNickname: createWeChatNicknameCheck(wechatAccessToken),
  qrTicketTtlMs: config.WECHAT_QR_TTL_SECONDS * 1000,
  bindCodeSecret: config.BIND_CODE_SECRET,
  accessTokenEncryptionKey: config.ACCESS_TOKEN_ENCRYPTION_KEY,
  tradingCalendar,
  hkTradingCalendar,
});

const stopSettlementScheduler = app.settlementJob
  ? startSettlementScheduler(
      app.settlementJob,
      {
        clock: { now: () => new Date() },
        calendar: tradingCalendar,
      },
      { runMinutes: parseSettlementRunMinutes(config.SETTLEMENT_ROUNDS) },
    )
  : () => undefined;

const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(`bafang-core listening on http://localhost:${info.port}`);
});

const stopPatAuditCleanup = startPatAuditCleanup(database);
const stopAccountDeletionScheduler = startAccountDeletionScheduler(database, {
  now: () => new Date(),
});
const stopRecurringPlanScheduler = app.recurringPlans
  ? startRecurringPlanScheduler(app.recurringPlans)
  : () => undefined;
const stopMarketScheduler = app.refreshPublicMarket
  ? startPublicMarketScheduler(
      app.refreshPublicMarket,
      () => clock.now(),
      marketStore?.initialConnection,
    )
  : () => undefined;
installShutdownHandlers(
  server,
  async () => {
    await Promise.all([
      stopSettlementScheduler(),
      stopPatAuditCleanup(),
      stopAccountDeletionScheduler(),
      stopRecurringPlanScheduler(),
      stopMarketScheduler(),
    ]);
  },
  {
    end: async () => {
      marketStore?.close();
      await pool.end();
    },
  },
);
