import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import {
  eastmoneySamples,
  estimateSamples,
  quoteSamples,
  RecordedUpstream,
  upstreamDown,
} from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

describe('watchlist', () => {
  let db: TestSchema;
  let app: App;
  let code = '';
  let now: Date;
  beforeEach(async () => {
    db = await createTestSchema();
    now = new Date('2026-11-06T02:00:00Z');
    const unavailable = upstreamDown();
    const estimates = estimateSamples({
      nav: (url) =>
        ['000002', '000003'].includes(url.searchParams.get('fundCode') ?? '')
          ? unavailable(url)
          : eastmoneySamples(url),
    });
    app = createApp({
      database: createDb(db.pool),
      upstream: new RecordedUpstream((url) =>
        url.hostname === 'qt.gtimg.cn' || url.hostname === 'd.10jqka.com.cn'
          ? quoteSamples(url)
          : estimates(url),
      ),
      clock: { now: () => now },
      mailer: {
        async sendVerificationCode(_email, value) {
          code = value;
        },
      },
      wechat: {
        async openid(value) {
          return value;
        },
      },
    });
  });
  afterEach(async () => dropTestSchema(db));
  const request = (path: string, method = 'GET', token = '') =>
    app.request(path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  async function login(identity: string) {
    const res = await app.request('/v1/auth/wechat/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: identity }),
    });
    return ((await res.json()) as { token: string }).token;
  }
  it('requires authentication, isolates users, validates codes, and is idempotent under concurrency', async () => {
    expect((await request('/v1/watchlist')).status).toBe(401);
    expect((await request('/v1/watchlist/bad', 'PUT')).status).toBe(401);
    const a = await login('a');
    const b = await login('b');
    expect((await request('/v1/watchlist/12345', 'PUT', a)).status).toBe(400);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request('/v1/watchlist/000001', 'PUT', a)),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(204));
    expect((await request('/v1/watchlist/000002', 'PUT', a)).status).toBe(204);
    expect(await (await request('/v1/watchlist', 'GET', a)).json()).toEqual({
      items: [{ code: '000001' }, { code: '000002' }],
    });
    expect(await (await request('/v1/watchlist', 'GET', b)).json()).toEqual({ items: [] });
    expect((await request('/v1/watchlist/000001', 'DELETE', b)).status).toBe(204);
    expect((await request('/v1/watchlist/000001', 'DELETE', a)).status).toBe(204);
    expect((await request('/v1/watchlist/000001', 'DELETE', a)).status).toBe(204);
    expect(await (await request('/v1/watchlist', 'GET', a)).json()).toEqual({
      items: [{ code: '000002' }],
    });
  });
  it('preserves an existing funded position when its fund is removed from the watchlist', async () => {
    const token = await login('position-owner');
    const fundCode = '110020';
    const channels = await request('/v1/channels', 'GET', token);
    expect(channels.status).toBe(200);
    const { items } = (await channels.json()) as { items: { id: string }[] };
    const created = await app.request('/v1/positions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: items[0]!.id, fundCode, shares: '100', totalCost: '150' }),
    });
    expect(created.status).toBe(201);
    const position = (await created.json()) as { id: string };
    expect(position).toMatchObject({ fundCode, shares: '100.0000', totalCost: '150.00' });

    const watchlistItem = `/v1/watchlist/${fundCode}`;
    expect((await request(watchlistItem, 'PUT', token)).status).toBe(204);
    const watchlist = await request('/v1/watchlist', 'GET', token);
    expect(watchlist.status).toBe(200);
    expect(await watchlist.json()).toEqual({ items: [{ code: fundCode }] });

    expect((await request(watchlistItem, 'DELETE', token)).status).toBe(204);
    expect(await (await request('/v1/watchlist', 'GET', token)).json()).toEqual({ items: [] });
    const detail = await request(`/v1/positions/${position.id}`, 'GET', token);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual(position);
  });
  it('merges watchlists when transferring a login method without positions', async () => {
    now = new Date('2026-11-06T13:00:00Z');
    const mini = await login('transfer');
    await request('/v1/watchlist/000001', 'PUT', mini);
    await request('/v1/watchlist/000002', 'PUT', mini);
    const index = await request('/v1/watchlist-items/index/000001.SH', 'PUT', mini);
    expect(index.status).toBe(200);
    const originalIndex = await index.json();
    expect(originalIndex).toMatchObject({ anchorPrice: '3649.18' });
    const fund = await request('/v1/watchlist-items/fund/110020', 'PUT', mini);
    expect(fund.status).toBe(200);
    const originalFund = await fund.json();
    expect(originalFund).toMatchObject({ anchorPrice: '1.6804' });
    await app.request('/v1/auth/email/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'web@example.com' }),
    });
    const loginRes = await app.request('/v1/auth/email/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'web@example.com', code, device: 'web' }),
    });
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const put = (value: string) =>
      app.request(`/v1/watchlist/${value}`, { method: 'PUT', headers: { Cookie: cookie } });
    await put('000002');
    await put('000003');
    await put('110020');
    const generated = await app.request('/v1/auth/bind-code', {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const bindCode = ((await generated.json()) as { code: string }).code;
    const bound = await app.request('/v1/auth/wechat/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'transfer', bindCode }),
    });
    expect(bound.status).toBe(200);
    const list = await app.request('/v1/watchlist', { headers: { Cookie: cookie } });
    const items = ((await list.json()) as { items: { code: string }[] }).items;
    expect(items.map((item) => item.code).sort()).toEqual(['000001', '000002', '000003', '110020']);
    const rich = await app.request('/v1/watchlist-items', { headers: { Cookie: cookie } });
    expect(rich.status).toBe(200);
    expect(await rich.json()).toMatchObject({
      items: expect.arrayContaining([originalIndex, originalFund]),
    });
    expect((await request('/v1/watchlist', 'GET', mini)).status).toBe(401);
  });
});
