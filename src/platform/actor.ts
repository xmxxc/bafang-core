import { AsyncLocalStorage } from 'node:async_hooks';

export type LedgerActor =
  | Readonly<{ kind: 'legacy' | 'web' | 'miniprogram'; id: null; name: null }>
  | Readonly<{ kind: 'recurring' | 'mcp'; id: string; name: string }>;

const ledgerActor = new AsyncLocalStorage<LedgerActor>();

/** 调用方从已验证的会话、访问令牌或已保存的定投计划取得来源。 */
export function withLedgerActor<T>(actor: LedgerActor, operation: () => T): T {
  return ledgerActor.run(Object.freeze({ ...actor }), operation);
}

export function currentLedgerActor(): LedgerActor | undefined {
  return ledgerActor.getStore();
}
