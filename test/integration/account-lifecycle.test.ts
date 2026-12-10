import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { createDb } from '../../src/db';
import { purgeExpiredAccounts } from '../../src/platform/account-lifecycle';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';
import { estimateSamples, RecordedUpstream } from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

const START = Date.parse('2026-11-06T02:00:00Z');
const DEADLINE = '2026-11-13T02:00:00.000Z';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const deletionPath = '/v1/me/deletion';
const exportPath = '/v1/me/export';

it('documents the Studio Cookie and marks responses no-store', async () => {
  const app = createApp();
  const response = await app.request(exportPath);
  expect(response.status).toBe(503);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const doc = (await (await app.request('/v1/openapi')).json()) as {
    paths: Record<string, Record<string, { security: unknown }>>;
  };
  for (const [path, method] of [
    [exportPath, 'get'],
    [deletionPath, 'get'],
    [deletionPath, 'post'],
  ] as const) {
    expect(doc.paths[path]?.[method]?.security).toEqual([{ SessionCookie: [] }]);
  }
});

describe('Studio user export and cooling deletion', () => {
  let fixture: TestSchema | undefined;
  let db: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createApp>;
  let now: number;
  let code: string;
  const clock = { now: () => new Date(now) };

  beforeEach(async () => {
    fixture = await createTestSchema();
    db = createDb(fixture.pool);
    now = START;
    code = '';
    app = createApp({
      accessTokenEncryptionKey: testAccessTokenEncryptionKey,
      database: db,
      clock,
      mailer: {
        async sendVerificationCode(_email, value) {
          code = value;
        },
      },
      upstream: new RecordedUpstream(estimateSamples()),
      tradingCalendar: new ChineseTradingCalendar([], [2026]),
    });
  });

  afterEach(async () => {
    if (fixture) await dropTestSchema(fixture);
    fixture = undefined;
  });

  async function request(
    path: string,
    method: string,
    headers: Record<string, string> = {},
    body?: object,
  ) {
    return app.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function receiveCode(email: string) {
    expect((await request('/v1/auth/email/request', 'POST', {}, { email })).status).toBe(200);
  }

  function login(email: string, device: 'web' | 'miniprogram' = 'web', candidate = code) {
    return request('/v1/auth/email/login', 'POST', {}, { email, code: candidate, device });
  }

  async function webUser(email: string, sendCode = true) {
    if (sendCode) await receiveCode(email);
    const response = await login(email);
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    return { id: user.id, cookie, headers: { Cookie: cookie } };
  }

  async function create<T>(path: string, headers: Record<string, string>, body: object) {
    const response = await request(path, 'POST', headers, body);
    expect(response.status).toBe(201);
    return response.json() as Promise<T>;
  }

  function pat(headers: Record<string, string>, name: string) {
    return create<{ token: string; item: { id: string } }>('/v1/me/access-tokens', headers, {
      name,
    });
  }

  function schedule(headers: Record<string, string>, body: object = { confirm: true }) {
    return request(deletionPath, 'POST', headers, body);
  }

  it('requires a Studio Cookie, revokes all devices, and recovers only on successful identity verification', async () => {
    const email = 'privacy-owner@example.test';
    const owner = await webUser(email);
    const other = await webUser('privacy-other@example.test');
    const issued = await pat(owner.headers, 'MCP read');
    await pat(other.headers, 'other MCP read');
    now += 61_000;
    const secondWeb = await webUser(email);
    now += 61_000;
    await receiveCode(email);
    const mini = await login(email, 'miniprogram');
    expect(mini.status).toBe(200);
    const { token: miniToken } = (await mini.json()) as { token: string };

    const unauthorizedHeaders: Record<string, string>[] = [
      { Authorization: 'Bearer ' + owner.cookie.split('=')[1]! },
      { Authorization: 'Bearer ' + issued.token },
      { Cookie: 'bafang_session=' + miniToken },
    ];
    for (const headers of unauthorizedHeaders) {
      expect((await request(exportPath, 'GET', headers)).status).toBe(401);
      expect((await schedule(headers)).status).toBe(401);
    }
    expect((await schedule(owner.headers, { confirm: false })).status).toBe(400);
    const status = await request(deletionPath, 'GET', owner.headers);
    expect(await status.json()).toEqual({ pending: false, deleteAt: null });

    const deadline = now + WEEK_MS;
    const response = await schedule(owner.headers);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ deleteAt: new Date(deadline).toISOString() });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
    for (const headers of [
      owner.headers,
      secondWeb.headers,
      { Authorization: 'Bearer ' + miniToken },
    ]) {
      expect((await request('/v1/me', 'GET', headers)).status).toBe(401);
    }
    expect((await schedule(owner.headers)).status).toBe(401);

    now = deadline - 1;
    await receiveCode(email);
    const wrongCode = code === '000000' ? '111111' : '000000';
    expect((await login(email, 'web', wrongCode)).status).toBe(400);
    const recovered = await webUser(email, false);
    expect(recovered.id).toBe(owner.id);
    now = deadline;
    await purgeExpiredAccounts(db, clock.now());
    expect(await (await request(deletionPath, 'GET', recovered.headers)).json()).toEqual({
      pending: false,
      deleteAt: null,
    });
    expect(
      await (await request('/v1/me/access-tokens', 'GET', recovered.headers)).json(),
    ).toMatchObject({
      items: [
        {
          id: issued.item.id,
          revokedAt: new Date(deadline - WEEK_MS).toISOString(),
          revealable: false,
        },
      ],
    });
    expect(
      await (await request('/v1/me/access-tokens', 'GET', other.headers)).json(),
    ).toMatchObject({ items: [{ name: 'other MCP read', revokedAt: null }] });
    expect((await request('/v1/me', 'GET', owner.headers)).status).toBe(401);
    expect(
      (await request(`/v1/me/access-tokens/${issued.item.id}/reveal`, 'POST', recovered.headers))
        .status,
    ).toBe(404);
    expect(
      (
        await fixture!.pool.query('SELECT encrypted_token FROM access_tokens WHERE id = $1', [
          issued.item.id,
        ])
      ).rows,
    ).toEqual([{ encrypted_token: null }]);
  });

  it('exports only the owner’s data, including switch-ins with and without a position, and purges it at expiry', async () => {
    const email = 'export-owner@example.test';
    const owner = await webUser(email);
    const other = await webUser('export-other@example.test');
    const ownedChannel = await create<{ id: string }>('/v1/channels', owner.headers, {
      name: 'Owner channel',
    });
    const foreignChannel = await create<{ id: string }>('/v1/channels', other.headers, {
      name: 'Foreign channel',
    });
    const source = await create<{ id: string }>('/v1/positions', owner.headers, {
      channelId: ownedChannel.id,
      fundCode: '110020',
      shares: '10',
      totalCost: '100',
    });
    const target = await create<{ id: string }>('/v1/positions', owner.headers, {
      channelId: ownedChannel.id,
      fundCode: '040046',
      shares: '5',
      totalCost: '10',
    });
    const foreign = await create<{ id: string }>('/v1/positions', other.headers, {
      channelId: foreignChannel.id,
      fundCode: '110020',
      shares: '7',
      totalCost: '32',
    });
    const switchTerms = {
      targetChannelId: ownedChannel.id,
      shares: '2',
      outFeeRate: '0',
      inFeeRate: '0',
    };
    const withoutTarget = await create<{ id: string }>(
      `/v1/positions/${source.id}/switches`,
      owner.headers,
      {
        ...switchTerms,
        targetFundCode: '000001',
      },
    );
    const withTarget = await create<{ id: string }>(
      `/v1/positions/${source.id}/switches`,
      owner.headers,
      {
        ...switchTerms,
        targetFundCode: '040046',
      },
    );
    expect((await request('/v1/watchlist/000001', 'PUT', owner.headers)).status).toBe(204);
    expect((await request('/v1/watchlist/000216', 'PUT', other.headers)).status).toBe(204);
    const plan = await create<{ id: string }>('/v1/recurring-plans', owner.headers, {
      channelId: ownedChannel.id,
      fundCode: '110020',
      amount: '50',
      frequency: 'daily',
    });
    const issued = await pat(owner.headers, 'owned MCP');
    await pat(other.headers, 'foreign MCP');

    const response = await request(exportPath, 'GET', owner.headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    const stored = await fixture!.pool.query<{ encrypted_token: string }>(
      'SELECT encrypted_token FROM access_tokens WHERE id = $1',
      [issued.item.id],
    );
    expect(JSON.parse(text)).toMatchObject({
      version: 1,
      exportedAt: '2026-11-06T02:00:00.000Z',
      user: { id: owner.id },
      channels: expect.arrayContaining([expect.objectContaining({ id: ownedChannel.id })]),
      positions: expect.arrayContaining([
        expect.objectContaining({ id: source.id }),
        expect.objectContaining({ id: target.id }),
      ]),
      trades: expect.arrayContaining([
        expect.objectContaining({
          type: 'switch_out',
          positionId: source.id,
          switchId: withoutTarget.id,
        }),
        expect.objectContaining({
          type: 'switch_in',
          positionId: null,
          switchId: withoutTarget.id,
        }),
        expect.objectContaining({
          type: 'switch_in',
          positionId: target.id,
          switchId: withTarget.id,
        }),
      ]),
      switches: expect.arrayContaining([
        expect.objectContaining({
          id: withoutTarget.id,
          targetFundCode: '000001',
          sourcePositionId: source.id,
        }),
        expect.objectContaining({ id: withTarget.id, targetFundCode: '040046' }),
      ]),
      watchlist: [{ code: '000001', kind: 'fund' }],
      recurringPlans: [{ id: plan.id, amount: '50.00' }],
      accessTokens: [{ id: issued.item.id, name: 'owned MCP' }],
    });
    for (const excluded of [
      other.id,
      foreignChannel.id,
      foreign.id,
      'foreign MCP',
      '000216',
      issued.token,
      stored.rows[0]!.encrypted_token,
      'encryptedToken',
      owner.cookie.split('=')[1]!,
      email,
      'tokenHash',
      'sessionId',
      'codeHash',
      'passwordHash',
    ])
      expect(text).not.toContain(excluded);

    expect((await schedule(owner.headers)).status).toBe(202);
    now = Date.parse(DEADLINE);
    await receiveCode(email);
    expect((await login(email)).status).toBe(401);
    await Promise.all([
      purgeExpiredAccounts(db, clock.now()),
      purgeExpiredAccounts(db, clock.now()),
    ]);
    await purgeExpiredAccounts(db, clock.now());

    // The bound verification rows are purged too, so the expired account's latest request
    // does not impose a cooldown on a later sign-up with the same email.
    const fresh = await webUser(email);
    expect(fresh.id).not.toBe(owner.id);
    expect(await (await request(exportPath, 'GET', fresh.headers)).json()).toMatchObject({
      positions: [],
      trades: [],
      switches: [],
      watchlist: [],
      recurringPlans: [],
      accessTokens: [],
    });
    expect(await (await request(exportPath, 'GET', other.headers)).json()).toMatchObject({
      user: { id: other.id },
      positions: [{ id: foreign.id }],
      watchlist: [{ code: '000216' }],
      accessTokens: [{ name: 'foreign MCP', revokedAt: null }],
    });
  });

  it('checks the cooling deadline after the user row lock becomes available', async () => {
    const email = 'row-lock-owner@example.test';
    const owner = await webUser(email);
    expect((await schedule(owner.headers)).status).toBe(202);
    const locker = await fixture!.pool.connect();
    let loginAttempt: Promise<Response> | undefined;
    try {
      // Hold the row as a concurrency fixture. Login and its outcome still run through HTTP.
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner.id]);
      const pid = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      now = Date.parse(DEADLINE) - 1;
      await receiveCode(email);
      loginAttempt = login(email);
      await vi.waitFor(async () => {
        const { rows } = await fixture!.pool.query<{ waiting: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting',
          [pid],
        );
        expect(rows[0]?.waiting).toBe(true);
      });
      now += 1;
      await purgeExpiredAccounts(db, clock.now());
    } finally {
      await locker.query('ROLLBACK');
      locker.release();
      await loginAttempt;
    }
    expect((await loginAttempt)?.status).toBe(401);
    await purgeExpiredAccounts(db, clock.now());
    expect((await webUser(email)).id).not.toBe(owner.id);
  });
});
