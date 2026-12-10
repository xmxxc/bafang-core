import { randomBytes } from 'node:crypto';
import { and, asc, desc, eq, exists, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { sha256Hex } from '../auth/token';
import type { Db } from '../db';
import { sessions, users } from '../db/schema';
import { AuthError } from '../auth/service';
import { accessTokenAudits, accessTokens } from './token-schema';

const PAT_PREFIX = 'bafang_pat_';
const PAT_SUFFIX_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const MINUTE_MS = 60_000;
const PAT_BUDGET_LIMIT = 120;
const DAY_MS = 24 * 60 * MINUTE_MS;
const AUDIT_TTL_MS = 30 * DAY_MS;

export const accessTokenMetadata = {
  id: accessTokens.id,
  name: accessTokens.name,
  scope: accessTokens.scope,
  createdAt: accessTokens.createdAt,
  lastUsedAt: accessTokens.lastUsedAt,
  revokedAt: accessTokens.revokedAt,
};

export type AccessTokenMetadata = Pick<
  typeof accessTokens.$inferSelect,
  keyof typeof accessTokenMetadata
>;

export function listAccessTokens(db: Db, userId: string) {
  return db
    .select(accessTokenMetadata)
    .from(accessTokens)
    .where(eq(accessTokens.userId, userId))
    .orderBy(desc(accessTokens.createdAt), asc(accessTokens.id));
}

export async function issueAccessToken(
  db: Db,
  userId: string,
  sessionId: string,
  input: { name: string; scope: 'read' | 'write' },
  now: Date,
) {
  return db.transaction(async (tx) => {
    // Serialize issuance with the privacy worker's deletion scheduling and bulk revocation.
    const [user] = await tx
      .select({ deleteAfter: users.deleteAfter })
      .from(users)
      .where(eq(users.id, userId))
      .for('share');
    if (!user || user.deleteAfter !== null) return null;
    const [session] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, userId),
          eq(sessions.id, sessionId),
          eq(sessions.device, 'web'),
          isNull(sessions.revokedAt),
          gt(sessions.expiresAt, now),
        ),
      )
      .for('share');
    if (!session) throw new AuthError('unauthorized', '需要有效的网页会话', 401);

    const token = PAT_PREFIX + randomBytes(32).toString('base64url');
    const [item] = await tx
      .insert(accessTokens)
      .values({ userId, ...input, tokenHash: sha256Hex(token), createdAt: now })
      .returning(accessTokenMetadata);
    return { token, item: item! };
  });
}

export async function revokeAccessToken(db: Db, userId: string, id: string, now: Date) {
  const [item] = await db
    .update(accessTokens)
    .set({ revokedAt: sql`coalesce(${accessTokens.revokedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(accessTokens.userId, userId), eq(accessTokens.id, id)))
    .returning({ id: accessTokens.id });
  return !!item;
}

function activeAccessToken(db: Db) {
  return and(
    isNull(accessTokens.revokedAt),
    exists(
      db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, accessTokens.userId), isNull(users.deleteAfter))),
    ),
  );
}

export async function authenticatePat(
  db: Db,
  raw: string,
  now: Date,
): Promise<{ id: string; userId: string; name: string; scope: 'read' | 'write' } | null> {
  if (!raw.startsWith(PAT_PREFIX) || !PAT_SUFFIX_PATTERN.test(raw.slice(PAT_PREFIX.length))) {
    return null;
  }
  const [token] = await db
    .update(accessTokens)
    .set({
      lastUsedAt: sql`greatest(${accessTokens.lastUsedAt}, ${now.toISOString()}::timestamptz)`,
    })
    .where(and(eq(accessTokens.tokenHash, sha256Hex(raw)), activeAccessToken(db)))
    .returning({
      id: accessTokens.id,
      userId: accessTokens.userId,
      name: accessTokens.name,
      scope: accessTokens.scope,
    });
  return token ?? null;
}

export async function takePatBudget(db: Db, tokenId: string, now: Date): Promise<boolean> {
  const windowStart = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);
  const currentWindow = eq(accessTokens.budgetWindowAt, windowStart);
  const [token] = await db
    .update(accessTokens)
    .set({
      budgetWindowAt: windowStart,
      budgetUsed: sql`case when ${currentWindow} then ${accessTokens.budgetUsed} + 1 else 1 end`,
    })
    .where(
      and(
        eq(accessTokens.id, tokenId),
        activeAccessToken(db),
        or(
          isNull(accessTokens.budgetWindowAt),
          lt(accessTokens.budgetWindowAt, windowStart),
          and(currentWindow, lt(accessTokens.budgetUsed, PAT_BUDGET_LIMIT)),
        ),
      ),
    )
    .returning({ id: accessTokens.id });
  return !!token;
}

export async function appendPatAudit(
  db: Pick<Db, 'insert'>,
  { tokenId, tool, success }: { tokenId: string; tool: string; success: boolean },
  now: Date,
): Promise<void> {
  await db.insert(accessTokenAudits).values({ tokenId, tool, success, occurredAt: now });
}

export async function purgePatAudits(db: Db, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - AUDIT_TTL_MS);
  await db.delete(accessTokenAudits).where(lte(accessTokenAudits.occurredAt, cutoff));
}

export function startPatAuditCleanup(db: Db): () => Promise<void> {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= purgePatAudits(db, new Date())
      .catch(() => console.error('[bafang-core] access token audit cleanup failed'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, DAY_MS).unref();
  tick();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
