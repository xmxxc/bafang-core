import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Clock } from '../clock';
import type { Db } from '../db';
import { users } from '../db/schema';
import { accessTokens } from '../platform/token-schema';
import { appendPatAudit, type authenticatePat } from '../platform/tokens';
import { canonicalJson, ToolError, toolResult } from './results';
import { mcpWriteRequests } from './schema';

export type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
export type Pat = NonNullable<Awaited<ReturnType<typeof authenticatePat>>>;

export async function mcpWrite(
  db: Db,
  clock: Clock,
  pat: Pat,
  operation: string,
  requestId: string,
  payload: object,
  execute: (tx: Transaction) => Promise<object>,
) {
  if (pat.scope !== 'write') throw new ToolError('write_scope_required', '需要写权限访问令牌');
  const fingerprint = createHash('sha256')
    .update(canonicalJson([operation, payload]))
    .digest('hex');
  return db.transaction(async (tx) => {
    // The domain and account lifecycle both lock the user before mutating owned records.
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, pat.userId), isNull(users.deleteAfter)))
      .for('update');
    if (!user) throw new ToolError('unauthorized', '需要有效的访问令牌');
    const activeToken = tx
      .select({ id: accessTokens.id })
      .from(accessTokens)
      .where(
        and(
          eq(accessTokens.id, pat.id),
          eq(accessTokens.userId, pat.userId),
          eq(accessTokens.scope, 'write'),
          isNull(accessTokens.revokedAt),
        ),
      );
    const [token] = await activeToken;
    if (!token) throw new ToolError('unauthorized', '需要有效的写权限访问令牌');

    const key = and(
      eq(mcpWriteRequests.tokenId, pat.id),
      eq(mcpWriteRequests.requestId, requestId),
    );
    const [claim] = await tx
      .insert(mcpWriteRequests)
      .values({ tokenId: pat.id, requestId, operation, fingerprint })
      .onConflictDoNothing()
      .returning({ requestId: mcpWriteRequests.requestId });
    let result;
    if (claim) {
      result = toolResult(await execute(tx));
      await tx.update(mcpWriteRequests).set({ result: result.structuredContent }).where(key);
    } else {
      const [existing] = await tx.select().from(mcpWriteRequests).where(key);
      if (!existing?.result) throw new Error('MCP retry record missing its committed result');
      if (existing.operation !== operation || existing.fingerprint !== fingerprint) {
        throw new ToolError('request_id_conflict', '该 requestId 已用于另一项操作或参数');
      }
      result = toolResult(existing.result);
    }

    // Let other requests authenticate during upstream reads. Recheck under lock before committing.
    const [currentToken] = await activeToken.for('share');
    if (!currentToken) throw new ToolError('unauthorized', '需要有效的写权限访问令牌');
    await appendPatAudit(tx, { tokenId: pat.id, tool: operation, success: true }, clock.now());
    return result;
  });
}
