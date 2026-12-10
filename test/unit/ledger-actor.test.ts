import { describe, expect, it } from 'vitest';
import { currentLedgerActor, withLedgerActor } from '../../src/platform/actor';

describe('ledger actor context', () => {
  it('isolates parallel operations and copies the actor before awaiting', async () => {
    const actor = {
      kind: 'mcp' as const,
      id: '01931f7c-33cd-7f7d-9ec4-cb35a3b38d3a',
      name: '原始名称',
    };
    const mcp = withLedgerActor(actor, async () => {
      await Promise.resolve();
      return currentLedgerActor();
    });
    const web = withLedgerActor({ kind: 'web', id: null, name: null }, async () => {
      await Promise.resolve();
      return currentLedgerActor();
    });
    actor.name = '更新名称';
    expect(await Promise.all([mcp, web])).toEqual([
      { kind: 'mcp', id: actor.id, name: '原始名称' },
      { kind: 'web', id: null, name: null },
    ]);
    expect(currentLedgerActor()).toBeUndefined();
  });
});
