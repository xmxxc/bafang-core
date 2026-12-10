import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { generateSessionToken, sha256Hex } from '../../src/auth/token';
import { createDb, migrateSchema, MIGRATIONS_FOLDER, type Db } from '../../src/db';
import { accessTokens } from '../../src/platform/token-schema';
import type { SwitchView } from '../../src/positions/trades';
import type { EmailLoginResponse } from '../../src/routes/auth';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';
import { eastmoneySamples, RecordedUpstream, sample } from '../support/recorded-upstream';
import { migrationFolderThrough } from '../support/migrations';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

describe('交易来源', () => {
  let schema: TestSchema | undefined;
  let database: Db;
  let app: App;
  let now: Date;
  let verificationCode: string;
  const clock = { now: () => now };
  const calendar = new ChineseTradingCalendar([], [2026]);
  const upstream = new RecordedUpstream((url) =>
    url.hostname === 'api.fund.eastmoney.com' &&
    url.searchParams.get('fundCode') === '000001' &&
    url.searchParams.get('pageSize') === '1'
      ? sample('eastmoney/nav-000001-latest-2026-11-06.json')
      : eastmoneySamples(url),
  );
  const buy = { type: 'buy', amount: '100', feeRate: '0' } as const;

  async function setup(migrationsFolder?: string) {
    schema = await createTestSchema(migrationsFolder);
    database = createDb(schema.pool);
    now = new Date('2026-11-06T06:59:59Z');
    app = createApp({
      accessTokenEncryptionKey: testAccessTokenEncryptionKey,
      database,
      clock,
      tradingCalendar: calendar,
      upstream,
      mailer: {
        async sendVerificationCode(_email, code) {
          verificationCode = code;
        },
      },
    });
    return schema;
  }
  afterEach(async () => {
    if (schema) await dropTestSchema(schema);
    schema = undefined;
  });

  function request(
    path: string,
    options: { method?: string; headers?: Headers; body?: unknown } = {},
  ) {
    const headers = new Headers(options.headers);
    headers.set('Content-Type', 'application/json');
    return app.request(path, {
      method: options.method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  async function login(device: 'web' | 'miniprogram') {
    const email = `${randomUUID()}@example.com`;
    expect(
      (await request('/v1/auth/email/request', { method: 'POST', body: { email } })).status,
    ).toBe(200);
    const response = await request('/v1/auth/email/login', {
      method: 'POST',
      body: { email, code: verificationCode, device },
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as EmailLoginResponse;
    const headers = new Headers();
    if (device === 'web') {
      headers.set('Cookie', response.headers.getSetCookie()[0]!.split(';')[0]!);
    } else {
      headers.set('Authorization', `Bearer ${result.token!}`);
    }
    return headers;
  }

  async function position(headers: Headers, fundCode = '110020') {
    const channels = (await (await request('/v1/channels', { headers })).json()) as {
      items: { id: string }[];
    };
    const channelId = channels.items[0]!.id;
    const response = await request('/v1/positions', {
      method: 'POST',
      headers,
      body: { fundCode, channelId, shares: '100', totalCost: '150' },
    });
    expect(response.status).toBe(201);
    return { id: ((await response.json()) as { id: string }).id, channelId };
  }

  it.each(['web', 'miniprogram'] as const)(
    'derives the trade source from its authenticated %s session and rejects supplied provenance',
    async (device) => {
      await setup();
      const headers = await login(device);
      const { id } = await position(headers);
      const path = `/v1/positions/${id}/trades`;
      const raw = { kind: 'mcp', id: randomUUID(), name: '伪造来源' };
      for (const field of ['source', 'provenance']) {
        expect(
          (await request(path, { method: 'POST', headers, body: { ...buy, [field]: raw } })).status,
        ).toBe(400);
      }
      headers.set('X-Source', 'mcp');
      const response = await request(path, { method: 'POST', headers, body: buy });
      expect(response.status).toBe(201);
      const trade: unknown = await response.json();
      expect(trade).toMatchObject({
        source: 'web',
        provenance: { kind: device, id: null, name: null },
      });
      expect(await (await request(path, { headers })).json()).toEqual({ items: [trade] });
    },
  );

  it('marks pre-migration trades as legacy and keeps their original source text', async () => {
    const prior = await migrationFolderThrough(16);
    const id = randomUUID();
    const token = generateSessionToken();
    try {
      const { pool, schema } = await setup(prior);
      const userId = randomUUID();
      const channelId = randomUUID();
      await pool.query('INSERT INTO users (id) VALUES ($1)', [userId]);
      await pool.query('INSERT INTO channels (id, user_id, name) VALUES ($1, $2, $3)', [
        channelId,
        userId,
        '原有渠道',
      ]);
      await pool.query(
        `INSERT INTO positions (id, user_id, channel_id, fund_code, shares, total_cost, snapshot_date)
         VALUES ($1, $2, $3, '110020', 100, 150, '2026-11-06')`,
        [id, userId, channelId],
      );
      await pool.query(
        `INSERT INTO trades (position_id, type, amount, fee_rate, submitted_date, before_cutoff,
          application_date, settlement_date, source)
         VALUES ($1, 'buy', 100, 0, '2026-11-06', true, '2026-11-06', '2026-11-09', $2)`,
        [id, '原有来源'],
      );
      await pool.query(
        "INSERT INTO sessions (user_id, token_hash, device, expires_at) VALUES ($1, $2, 'web', $3)",
        [userId, sha256Hex(token), new Date('2026-11-07T00:00:00Z')],
      );
      await migrateSchema(pool, MIGRATIONS_FOLDER, schema);
    } finally {
      await rm(prior, { recursive: true, force: true });
    }
    const headers = new Headers({ Cookie: `bafang_session=${token}` });
    expect(await (await request(`/v1/positions/${id}/trades`, { headers })).json()).toMatchObject({
      items: [{ source: '原有来源', provenance: { kind: 'legacy', id: null, name: null } }],
    });
  });

  it('preserves an MCP source on both switch legs through token revocation and settlement', async () => {
    await setup();
    const headers = await login('web');
    const { id, channelId } = await position(headers);
    const tokensPath = '/v1/me/access-tokens';
    const issued = await request(tokensPath, {
      method: 'POST',
      headers,
      body: { name: '再平衡', scope: 'write' },
    });
    expect(issued.status).toBe(201);
    const { token, item } = (await issued.json()) as { token: string; item: { id: string } };
    const provenance = { kind: 'mcp', id: item.id, name: '再平衡' } as const;
    const input = {
      targetFundCode: '000001',
      targetChannelId: channelId,
      shares: '40',
      outFeeRate: '0',
      inFeeRate: '0',
    };
    const mcpHeaders = new Headers({
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
    });
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'switch_create',
        arguments: { ...input, positionId: id, requestId: randomUUID() },
      },
    };
    const mcp = await request('/mcp', { method: 'POST', headers: mcpHeaders, body: call });
    expect(mcp.status).toBe(200);
    const { result } = (await mcp.json()) as { result: { structuredContent: SwitchView } };
    const transfer = result.structuredContent;
    expect(transfer.items).toMatchObject([
      { type: 'switch_out', provenance },
      { type: 'switch_in', positionId: null, provenance },
    ]);

    const response = await request(`/v1/positions/${id}/switches`, {
      method: 'POST',
      headers,
      body: input,
    });
    expect(response.status).toBe(201);
    const cancelled = (await response.json()) as SwitchView;
    const incoming = cancelled.items[1]!;
    expect(cancelled.items.map((leg) => leg.provenance)).toEqual([
      { kind: 'web', id: null, name: null },
      { kind: 'web', id: null, name: null },
    ]);
    expect(incoming.positionId).toBeNull();
    expect(
      (
        await request(`/v1/switches/${cancelled.id}/trades/${incoming.id}`, {
          method: 'DELETE',
          headers,
        })
      ).status,
    ).toBe(204);
    expect((await request(`/v1/switches/${cancelled.id}`, { headers })).status).toBe(404);

    expect(
      (await request(`${tokensPath}/${provenance.id}`, { method: 'DELETE', headers })).status,
    ).toBe(204);
    expect(
      (await request('/mcp', { method: 'POST', headers: mcpHeaders, body: call })).status,
    ).toBe(401);
    const detailPath = `/v1/switches/${transfer.id}`;
    expect(await (await request(detailPath, { headers })).json()).toEqual(transfer);
    await database.delete(accessTokens).where(eq(accessTokens.id, provenance.id));

    now = new Date('2026-11-10T13:30:00Z');
    expect(
      (
        await request(`${detailPath}/trades/${transfer.items[1]!.id}`, {
          method: 'DELETE',
          headers,
        })
      ).status,
    ).toBe(409);
    expect(await (await request(detailPath, { headers })).json()).toEqual(transfer);
    expect(await app.runSettlement()).toMatchObject({ confirmed: 2, pending: 0, failed: 0 });
    const settled = (await (await request(detailPath, { headers })).json()) as SwitchView;
    expect(settled.items).toMatchObject([
      { status: 'confirmed', provenance },
      { status: 'confirmed', provenance },
    ]);
    const target = settled.items[1]!;
    expect(target.positionId).toEqual(expect.any(String));
    expect(
      await (await request(`/v1/positions/${target.positionId}/trades`, { headers })).json(),
    ).toEqual({ items: [target] });
  });

  it('keeps the generated buy and its source after deleting the plan', async () => {
    await setup();
    const headers = await login('web');
    const { channelId } = await position(headers);
    const planPath = '/v1/recurring-plans';
    const response = await request(planPath, {
      method: 'POST',
      headers,
      body: { channelId, fundCode: '000001', frequency: 'daily', amount: '100' },
    });
    expect(response.status).toBe(201);
    const plan = (await response.json()) as { id: string };
    await app.recurringPlans!.runDue();
    const { items } = (await (
      await request('/v1/positions?includeCleared=true', { headers })
    ).json()) as { items: { id: string; fundCode: string }[] };
    const generated = items.find((item) => item.fundCode === '000001');
    expect(generated?.id).toEqual(expect.any(String));
    const path = `/v1/positions/${generated!.id}/trades`;
    const history = (await (await request(path, { headers })).json()) as {
      items: { id: string }[];
    };
    expect(history).toMatchObject({
      items: [
        {
          provenance: { kind: 'recurring', id: plan.id, name: '定投计划 · 华夏成长混合' },
          settlementDate: '2026-11-09',
        },
      ],
    });
    expect((await request(`${planPath}/${plan.id}`, { method: 'DELETE', headers })).status).toBe(
      204,
    );
    expect(await (await request(path, { headers })).json()).toEqual(history);
    expect(
      (await request(`${path}/${history.items[0]!.id}`, { method: 'DELETE', headers })).status,
    ).toBe(204);
    expect(await (await request(path, { headers })).json()).toEqual({ items: [] });
  });
});
