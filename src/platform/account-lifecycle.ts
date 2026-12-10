import { and, asc, eq, exists, gt, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { AuthError } from '../auth/service';
import type { Clock } from '../clock';
import type { Db } from '../db';
import {
  bindCodes,
  bindCodeFailures,
  channels,
  emailVerificationCodes,
  githubOAuthStates,
  loginMethods,
  positions,
  qrLoginTickets,
  sessions,
  switches,
  trades,
  users,
  watchlistItems,
} from '../db/schema';
import { recurringPlans } from './plan-schema';
import { accessTokens } from './token-schema';
import { accessTokenMetadata } from './tokens';

const DAY_MS = 24 * 60 * 60 * 1000;
const COOLING_MS = 7 * DAY_MS;
const PURGE_BATCH_SIZE = 50;
const PURGE_INTERVAL_MS = 60_000;

const switchSource = alias(positions, 'export_switch_source');
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];

async function exportAccount(db: Db, clock: Clock, userId: string, sessionId: string) {
  return db.transaction(
    async (tx) => {
      const exportedAt = clock.now();
      const [user] = await tx
        .select({ id: users.id, nickname: users.nickname, createdAt: users.createdAt })
        .from(users)
        .innerJoin(sessions, eq(sessions.userId, users.id))
        .where(
          and(
            eq(users.id, userId),
            isNull(users.deleteAfter),
            eq(sessions.id, sessionId),
            eq(sessions.device, 'web'),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, exportedAt),
          ),
        );
      if (!user) throw new AuthError('unauthorized', '未登录或会话已失效', 401);

      const ownedChannels = await tx
        .select({
          id: channels.id,
          name: channels.name,
          sortOrder: channels.sortOrder,
          createdAt: channels.createdAt,
        })
        .from(channels)
        .where(eq(channels.userId, userId))
        .orderBy(asc(channels.sortOrder), asc(channels.id));
      const ownedPositions = await tx
        .select({
          id: positions.id,
          channelId: positions.channelId,
          fundCode: positions.fundCode,
          shares: positions.shares,
          totalCost: positions.totalCost,
          realizedGain: positions.realizedGain,
          realizedGainCost: positions.realizedGainCost,
          snapshotDate: positions.snapshotDate,
          createdAt: positions.createdAt,
          updatedAt: positions.updatedAt,
        })
        .from(positions)
        .innerJoin(channels, and(eq(channels.id, positions.channelId), eq(channels.userId, userId)))
        .where(eq(positions.userId, userId))
        .orderBy(asc(positions.createdAt), asc(positions.id));
      const ownedSwitches = await tx
        .select({
          id: switches.id,
          sourcePositionId: switches.sourcePositionId,
          targetFundCode: switches.targetFundCode,
        })
        .from(switches)
        .innerJoin(positions, eq(positions.id, switches.sourcePositionId))
        .where(eq(positions.userId, userId))
        .orderBy(asc(switches.id));
      const ownedTrades = await tx
        .select({
          id: trades.id,
          positionId: trades.positionId,
          switchId: trades.switchId,
          type: trades.type,
          status: trades.status,
          submittedDate: trades.submittedDate,
          beforeCutoff: trades.beforeCutoff,
          applicationDate: trades.applicationDate,
          settlementDate: trades.settlementDate,
          amount: trades.amount,
          shares: trades.shares,
          feeRate: trades.feeRate,
          confirmedNav: trades.confirmedNav,
          confirmedShares: trades.confirmedShares,
          source: trades.source,
          sourceKind: trades.sourceKind,
          sourceId: trades.sourceId,
          sourceName: trades.sourceName,
          createdAt: trades.createdAt,
        })
        .from(trades)
        .leftJoin(positions, eq(positions.id, trades.positionId))
        .leftJoin(switches, eq(switches.id, trades.switchId))
        .leftJoin(switchSource, eq(switchSource.id, switches.sourcePositionId))
        .where(
          or(
            and(isNull(trades.switchId), eq(positions.userId, userId)),
            and(
              eq(switchSource.userId, userId),
              or(isNull(trades.positionId), eq(positions.userId, userId)),
            ),
          ),
        )
        .orderBy(asc(trades.createdAt), asc(trades.id));
      const watchlist = await tx
        .select({
          kind: watchlistItems.kind,
          code: watchlistItems.fundCode,
          anchorPrice: watchlistItems.anchorPrice,
          anchorAt: watchlistItems.anchorAt,
          createdAt: watchlistItems.createdAt,
        })
        .from(watchlistItems)
        .where(eq(watchlistItems.userId, userId))
        .orderBy(
          asc(watchlistItems.createdAt),
          asc(watchlistItems.kind),
          asc(watchlistItems.fundCode),
        );
      const plans = await tx
        .select({
          id: recurringPlans.id,
          channelId: recurringPlans.channelId,
          fundCode: recurringPlans.fundCode,
          amount: recurringPlans.amount,
          frequency: recurringPlans.frequency,
          frequencyDay: recurringPlans.frequencyDay,
          active: recurringPlans.active,
          startDate: recurringPlans.startDate,
          feeRate: recurringPlans.feeRate,
          cursorDate: recurringPlans.cursorDate,
          createdAt: recurringPlans.createdAt,
        })
        .from(recurringPlans)
        .innerJoin(
          channels,
          and(eq(channels.id, recurringPlans.channelId), eq(channels.userId, userId)),
        )
        .where(eq(recurringPlans.userId, userId))
        .orderBy(asc(recurringPlans.createdAt), asc(recurringPlans.id));
      const tokens = await tx
        .select(accessTokenMetadata)
        .from(accessTokens)
        .where(eq(accessTokens.userId, userId))
        .orderBy(asc(accessTokens.createdAt), asc(accessTokens.id));

      function serializeCreatedAt<T extends { createdAt: Date }>(item: T) {
        return { ...item, createdAt: item.createdAt.toISOString() };
      }
      return {
        version: 1 as const,
        exportedAt: exportedAt.toISOString(),
        user: serializeCreatedAt(user),
        channels: ownedChannels.map(serializeCreatedAt),
        positions: ownedPositions.map((item) => ({
          ...serializeCreatedAt(item),
          updatedAt: item.updatedAt.toISOString(),
        })),
        trades: ownedTrades.map(({ sourceKind, sourceId, sourceName, ...item }) => ({
          ...serializeCreatedAt(item),
          provenance: { kind: sourceKind, id: sourceId, name: sourceName },
        })),
        switches: ownedSwitches,
        watchlist: watchlist.map(serializeCreatedAt),
        recurringPlans: plans.map(serializeCreatedAt),
        accessTokens: tokens.map((item) => ({
          ...serializeCreatedAt(item),
          lastUsedAt: item.lastUsedAt?.toISOString() ?? null,
          revokedAt: item.revokedAt?.toISOString() ?? null,
        })),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export function createAccountLifecycle(db: Db, clock: Clock) {
  return {
    export: (userId: string, sessionId: string) => exportAccount(db, clock, userId, sessionId),

    async deletionStatus(userId: string) {
      const [user] = await db
        .select({ deleteAfter: users.deleteAfter })
        .from(users)
        .where(eq(users.id, userId));
      if (!user) throw new AuthError('unauthorized', '未登录或会话已失效', 401);
      return {
        pending: user.deleteAfter !== null,
        deleteAt: user.deleteAfter?.toISOString() ?? null,
      };
    },

    async scheduleDeletion(userId: string, sessionId: string) {
      return db.transaction(async (tx) => {
        const [user] = await tx
          .select({ deleteAfter: users.deleteAfter })
          .from(users)
          .where(eq(users.id, userId))
          .for('update');
        const now = clock.now();
        // Middleware may have authenticated just before a concurrent request revoked this session.
        const [session] = await tx
          .select({ id: sessions.id })
          .from(sessions)
          .where(
            and(
              eq(sessions.id, sessionId),
              eq(sessions.userId, userId),
              eq(sessions.device, 'web'),
              isNull(sessions.revokedAt),
              gt(sessions.expiresAt, now),
            ),
          )
          .for('update');
        if (!user || user.deleteAfter || !session) {
          throw new AuthError('unauthorized', '未登录或会话已失效', 401);
        }

        const deleteAfter = new Date(now.getTime() + COOLING_MS);
        await tx.update(users).set({ deleteAfter }).where(eq(users.id, userId));
        await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)));
        await tx
          .update(accessTokens)
          .set({ revokedAt: now, encryptedToken: null })
          .where(and(eq(accessTokens.userId, userId), isNull(accessTokens.revokedAt)));
        // Outstanding tickets and codes must not turn into new sessions after sign-out.
        await tx.delete(qrLoginTickets).where(eq(qrLoginTickets.userId, userId));
        await tx.delete(githubOAuthStates).where(eq(githubOAuthStates.userId, userId));
        await tx
          .update(bindCodes)
          .set({ active: false, usedAt: now })
          .where(and(eq(bindCodes.userId, userId), eq(bindCodes.active, true)));
        return { deleteAt: deleteAfter.toISOString() };
      });
    },
  };
}

async function hasForeignDependents(tx: Transaction, userId: string) {
  const otherUsersPositions = tx
    .select({ id: positions.id })
    .from(positions)
    .innerJoin(channels, eq(positions.channelId, channels.id))
    .where(and(eq(channels.userId, userId), ne(positions.userId, userId)));
  const otherUsersPlans = tx
    .select({ id: recurringPlans.id })
    .from(recurringPlans)
    .innerJoin(channels, eq(recurringPlans.channelId, channels.id))
    .where(and(eq(channels.userId, userId), ne(recurringPlans.userId, userId)));
  const mixedSwitches = tx
    .select({ id: trades.id })
    .from(trades)
    .innerJoin(positions, eq(positions.id, trades.positionId))
    .innerJoin(switches, eq(switches.id, trades.switchId))
    .innerJoin(switchSource, eq(switchSource.id, switches.sourcePositionId))
    .where(
      and(
        ne(positions.userId, switchSource.userId),
        or(eq(positions.userId, userId), eq(switchSource.userId, userId)),
      ),
    );
  const [conflict] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.id, userId),
        or(exists(otherUsersPositions), exists(otherUsersPlans), exists(mixedSwitches)),
      ),
    );
  return !!conflict;
}

async function purgeAccount(db: Db, userId: string, now: Date): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), lte(users.deleteAfter, now)))
      .for('update', { skipLocked: true });
    if (!user) return;
    // A malformed historical link must not let a user cascade delete somebody else's rows.
    if (await hasForeignDependents(tx, userId)) {
      console.error('[bafang-core] account deletion deferred due to inconsistent ledger ownership');
      return;
    }

    const methods = await tx
      .select({ type: loginMethods.type, externalId: loginMethods.externalId })
      .from(loginMethods)
      .where(eq(loginMethods.userId, userId));
    const email = methods.find((method) => method.type === 'email')?.externalId;
    if (email) {
      // Email login/link holds its identity lock before the user lock. Code issuance has a
      // separate per-address lock. If either is active, release the user and retry next tick.
      const {
        rows: [locks],
      } = await tx.execute<{ identity: boolean; issuance: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtext(${'email:' + email})) AS identity,
                     pg_try_advisory_xact_lock(hashtext(${email})) AS issuance`,
      );
      if (!locks?.identity || !locks.issuance) return;
    }

    const openid = methods.find((method) => method.type === 'wechat')?.externalId;
    if (openid) {
      const budget = and(eq(bindCodeFailures.scope, 'openid'), eq(bindCodeFailures.key, openid));
      const [existing] = await tx
        .select({ key: bindCodeFailures.key })
        .from(bindCodeFailures)
        .where(budget);
      if (existing) {
        // Binding obtains this budget lock before locking users. Never wait while holding the user.
        const [locked] = await tx
          .select({ key: bindCodeFailures.key })
          .from(bindCodeFailures)
          .where(budget)
          .for('update', { skipLocked: true });
        if (!locked) return;
        await tx.delete(bindCodeFailures).where(budget);
      }
    }

    if (email) {
      await tx.delete(emailVerificationCodes).where(eq(emailVerificationCodes.email, email));
    }

    // Position and switch cascades cover both settled legs and switch-ins without a position.
    // User FKs also clean up channels, credentials, plans, watchlist and import records.
    await tx.delete(users).where(eq(users.id, userId));
  });
}

type PurgeCursor = { id: string; deleteAfter: string };

export async function purgeExpiredAccounts(db: Db, now: Date, after?: PurgeCursor) {
  const candidates = await db
    .select({ id: users.id, deleteAfter: sql<string>`${users.deleteAfter}::text` })
    .from(users)
    .where(
      and(
        lte(users.deleteAfter, now),
        after &&
          sql`(${users.deleteAfter}, ${users.id}) > (${after.deleteAfter}::timestamptz, ${after.id}::uuid)`,
      ),
    )
    .orderBy(asc(users.deleteAfter), asc(users.id))
    .limit(PURGE_BATCH_SIZE);

  for (const { id } of candidates) {
    try {
      await purgeAccount(db, id, now);
    } catch {
      console.error('[bafang-core] expired user purge failed');
    }
  }
  // Keep walking even when some rows are locked or have an inconsistent owner. Wrap at the end.
  return candidates.length === PURGE_BATCH_SIZE ? candidates.at(-1) : undefined;
}

export function startAccountDeletionScheduler(db: Db, clock: Clock): () => Promise<void> {
  let running: Promise<void> | undefined;
  let after: PurgeCursor | undefined;
  function tick() {
    if (running) return;
    running = purgeExpiredAccounts(db, clock.now(), after)
      .then((last) => {
        after = last;
      })
      .catch(() => console.error('[bafang-core] account deletion purge failed'))
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(tick, PURGE_INTERVAL_MS);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
