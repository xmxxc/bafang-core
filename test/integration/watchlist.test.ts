import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

describe('watchlist', () => {
  let db: TestSchema;
  let app: App;
  let code = '';
  beforeEach(async () => {
    db = await createTestSchema();
    app = createApp({
      database: createDb(db.pool),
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
  it('merges watchlists when transferring a login method without positions', async () => {
    const mini = await login('transfer');
    await request('/v1/watchlist/000001', 'PUT', mini);
    await request('/v1/watchlist/000002', 'PUT', mini);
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
    expect(items.map((item) => item.code).sort()).toEqual(['000001', '000002', '000003']);
    expect((await request('/v1/watchlist', 'GET', mini)).status).toBe(401);
  });
});
