import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import type { EmailLoginResponse } from '../../src/routes/auth';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';
import { eastmoneySamples, RecordedUpstream } from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

const now = new Date('2026-11-06T00:00:00Z');
const fundCode = '110020';

describe('MCP ledger tools', () => {
  let schema: TestSchema | undefined;
  let app: App;
  let verificationCode: string;
  let accountNumber: number;

  beforeEach(async () => {
    schema = await createTestSchema();
    accountNumber = 0;
    app = createApp({
      accessTokenEncryptionKey: testAccessTokenEncryptionKey,
      database: createDb(schema.pool),
      clock: { now: () => now },
      tradingCalendar: new ChineseTradingCalendar([]),
      upstream: new RecordedUpstream(eastmoneySamples),
      mailer: {
        async sendVerificationCode(_email, code) {
          verificationCode = code;
        },
      },
      wechat: { openid: async (code) => code },
    });
  });

  afterEach(async () => {
    if (schema) await dropTestSchema(schema);
    schema = undefined;
  });

  function post(path: string, body: object, cookie?: string) {
    return app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    });
  }

  async function issue(cookie: string, name: string, scope: 'read' | 'write') {
    const issued = await post('/v1/me/access-tokens', { name, scope }, cookie);
    expect(issued.status).toBe(201);
    return (await issued.json()) as { token: string; item: { id: string } };
  }

  async function account(name: string) {
    const email = `mcp-${++accountNumber}@example.test`;
    expect((await post('/v1/auth/email/request', { email })).status).toBe(200);
    const login = await post('/v1/auth/email/login', {
      email,
      code: verificationCode,
      device: 'web',
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('Set-Cookie')!.split(';')[0]!;
    const { user } = (await login.json()) as EmailLoginResponse;
    const access = await issue(cookie, name, 'write');
    const list = await app.request('/v1/channels', { headers: { Cookie: cookie } });
    expect(list.status).toBe(200);
    const { items } = (await list.json()) as { items: { id: string }[] };
    return { cookie, userId: user.id, channelId: items[0]!.id, ...access };
  }

  function call(token: string, name: string, args: object, cookie?: string) {
    return app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
  }

  async function result(token: string, name: string, args: object) {
    const response = await call(token, name, args);
    expect(response.status).toBe(200);
    const reply = (await response.json()) as {
      result?: { structuredContent: Record<string, unknown>; isError?: boolean };
    };
    expect(reply.result).toBeDefined();
    return reply.result!;
  }

  async function position(owner: { token: string; channelId: string }) {
    const created = await result(owner.token, 'position_create', {
      requestId: 'create-position',
      channelId: owner.channelId,
      fundCode,
      shares: '100',
      totalCost: '150',
    });
    expect(created.structuredContent).toMatchObject({ fundCode, shares: '100.0000' });
    return created.structuredContent.id as string;
  }

  it('uses the authenticating token for trade provenance and commits a concurrent retry only once', async () => {
    const owner = await account('Ledger BOT');
    const positionId = await position(owner);
    const argumentsA = {
      requestId: 'one-purchase',
      positionId,
      trade: { type: 'buy', amount: '5.00', feeRate: '0' },
    };
    const attempts = await Promise.all(
      Array.from({ length: 6 }, () => result(owner.token, 'trade_record', argumentsA)),
    );
    expect(
      attempts.every((entry) => entry.structuredContent.id === attempts[0]?.structuredContent.id),
    ).toBe(true);
    const tradeId = attempts[0]!.structuredContent.id;
    expect(attempts[0]!.structuredContent).toMatchObject({
      amount: '5.00',
      provenance: { kind: 'mcp', id: owner.item.id, name: 'Ledger BOT' },
    });
    const reordered = await result(owner.token, 'trade_record', {
      trade: { feeRate: '0', amount: '5.00', type: 'buy' },
      positionId,
      requestId: 'one-purchase',
    });
    expect(reordered).toEqual(attempts[0]);

    const conflict = await result(owner.token, 'trade_record', {
      ...argumentsA,
      trade: { type: 'buy', amount: '6.00', feeRate: '0' },
    });
    expect(conflict).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'request_id_conflict' } },
    });
    const operationConflict = await result(owner.token, 'watchlist_add', {
      code: fundCode,
      requestId: 'one-purchase',
    });
    expect(operationConflict.structuredContent).toMatchObject({
      error: { code: 'request_id_conflict' },
    });
    const listing = await result(owner.token, 'trades_list', { positionId });
    expect(listing.structuredContent).toMatchObject({ items: [{ id: tradeId }] });
    expect(listing.structuredContent.items).toHaveLength(1);

    const cancel = { requestId: 'cancel-record', positionId, tradeId };
    expect((await result(owner.token, 'trade_cancel', cancel)).structuredContent).toEqual({
      cancelled: true,
    });
    expect((await result(owner.token, 'trade_cancel', cancel)).structuredContent).toEqual({
      cancelled: true,
    });
  });

  it('rolls back the domain mutation and key when persistence of the replay result fails', async () => {
    const owner = await account('Rollback check');
    await schema!.pool.query(
      "ALTER TABLE mcp_write_requests ADD CONSTRAINT simulate_mcp_error CHECK (request_id <> 'retry-key' OR result IS NULL)",
    );
    const args = { requestId: 'retry-key', code: fundCode };
    expect((await result(owner.token, 'watchlist_add', args)).isError).toBe(true);
    expect((await result(owner.token, 'watchlist_list', {})).structuredContent.items).toHaveLength(
      0,
    );
    await schema!.pool.query('ALTER TABLE mcp_write_requests DROP CONSTRAINT simulate_mcp_error');
    expect((await result(owner.token, 'watchlist_add', args)).structuredContent).toEqual({
      code: fundCode,
      onWatchlist: true,
    });
  });

  it('isolates account IDs and retry keys, and checks token scope and revocation every request', async () => {
    const owner = await account('Owner');
    const stranger = await account('Stranger');
    const reader = await issue(owner.cookie, 'Read only', 'read');
    const miniLogin = await post('/v1/auth/wechat/login', { code: 'mcp-mini' });
    expect(miniLogin.status).toBe(200);
    const mini = (await miniLogin.json()) as { token: string };
    expect((await call(mini.token, 'channels_list', {})).status).toBe(401);
    expect((await call('', 'channels_list', {}, owner.cookie)).status).toBe(401);
    const positionId = await position(owner);
    const otherRead = await result(stranger.token, 'position_detail', { positionId });
    expect(otherRead).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'not_found' } },
    });
    const otherWrite = await result(stranger.token, 'position_calibrate', {
      positionId,
      requestId: 'foreign-position',
      shares: '55',
      totalCost: '50',
    });
    expect(otherWrite.structuredContent).toMatchObject({ error: { code: 'not_found' } });
    const accountSpoof = await call(stranger.token, 'position_detail', {
      positionId,
      userId: owner.userId,
    });
    expect(await accountSpoof.json()).toMatchObject({ error: { code: -32602 } });

    const args = { requestId: 'create-position', code: fundCode };
    const denied = await result(reader.token, 'watchlist_add', args);
    expect(denied.structuredContent).toMatchObject({ error: { code: 'write_scope_required' } });
    expect((await result(stranger.token, 'watchlist_add', args)).structuredContent).toEqual({
      code: fundCode,
      onWatchlist: true,
    });
    expect((await result(owner.token, 'watchlist_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });

    expect(
      (
        await app.request(`/v1/me/access-tokens/${stranger.item.id}`, {
          method: 'DELETE',
          headers: { Cookie: stranger.cookie },
        })
      ).status,
    ).toBe(204);
    expect((await call(stranger.token, 'watchlist_add', args)).status).toBe(401);
    expect((await post('/v1/me/deletion', { confirm: true }, owner.cookie)).status).toBe(202);
    expect((await call(owner.token, 'positions_list', {})).status).toBe(401);
  });

  it('creates, reads, pauses and removes a plan with owner isolation and replay', async () => {
    const owner = await account('Plan owner');
    const stranger = await account('Other account');
    const create = {
      requestId: 'create-plan',
      channelId: owner.channelId,
      fundCode,
      frequency: 'weekly',
      frequencyDay: 1,
      amount: '100.00',
    };
    const created = await result(owner.token, 'plan_create', create);
    expect(created.structuredContent).toMatchObject({ amount: '100.00', active: true });
    const id = created.structuredContent.id;
    expect((await result(owner.token, 'plan_create', create)).structuredContent).toEqual(
      created.structuredContent,
    );
    expect((await result(owner.token, 'plans_list', {})).structuredContent).toMatchObject({
      items: [{ id }],
      nextOffset: null,
    });
    expect((await result(stranger.token, 'plans_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });
    expect(
      (await result(stranger.token, 'plan_remove', { id, requestId: 'foreign-plan' }))
        .structuredContent,
    ).toMatchObject({ error: { code: 'not_found' } });
    expect(
      (await result(owner.token, 'plan_update', { id, active: false, requestId: 'pause-plan' }))
        .structuredContent,
    ).toMatchObject({ active: false, nextRunDate: null });
    const remove = { id, requestId: 'remove-plan' };
    expect((await result(owner.token, 'plan_remove', remove)).structuredContent).toEqual({
      removed: true,
    });
    expect((await result(owner.token, 'plan_remove', remove)).structuredContent).toEqual({
      removed: true,
    });
    expect((await result(owner.token, 'plans_list', {})).structuredContent).toEqual({
      items: [],
      nextOffset: null,
    });
  });
});
