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
  it('manages isolated groups independently of funded positions and watchlist', async () => {
    const a = await login('groups-a');
    const b = await login('groups-b');
    const send = (path: string, method: string, token: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    expect((await request('/v1/watchlist/groups')).status).toBe(401);
    expect((await send('/v1/watchlist/groups', 'POST', a, { name: ' ', codes: [] })).status).toBe(
      400,
    );
    expect(
      (await send('/v1/watchlist/groups', 'POST', a, { name: 'a', codes: ['123'] })).status,
    ).toBe(400);
    expect(
      (
        await send('/v1/watchlist/groups', 'POST', a, {
          name: 'a',
          codes: Array(501).fill('000001'),
        })
      ).status,
    ).toBe(400);
    const created = await send('/v1/watchlist/groups', 'POST', a, {
      name: '  核心  ',
      codes: ['000002', '000001', '000002'],
    });
    expect(created.status).toBe(201);
    const group = (await created.json()) as { id: string; name: string; codes: string[] };
    expect(group).toEqual({ id: expect.any(String), name: '核心', codes: ['000002', '000001'] });
    const other = await send('/v1/watchlist/groups', 'POST', a, { name: '空' });
    expect(await other.json()).toMatchObject({ name: '空', codes: [] });
    expect(await (await request('/v1/watchlist/groups', 'GET', b)).json()).toEqual({ items: [] });
    expect(
      (await send(`/v1/watchlist/groups/${group.id}`, 'PUT', b, { name: 'x', codes: [] })).status,
    ).toBe(404);
    expect((await request(`/v1/watchlist/groups/${group.id}`, 'DELETE', b)).status).toBe(404);
    expect((await request('/v1/watchlist/groups/bad', 'DELETE', a)).status).toBe(400);
    const replacement = { name: '新', codes: ['000001', '000001'] };
    const updated = await send(`/v1/watchlist/groups/${group.id}`, 'PUT', a, replacement);
    expect(await updated.json()).toEqual({ id: group.id, name: '新', codes: ['000001'] });
    expect(
      await (await send(`/v1/watchlist/groups/${group.id}`, 'PUT', a, replacement)).json(),
    ).toEqual({ id: group.id, name: '新', codes: ['000001'] });
    const listed = (await (await request('/v1/watchlist/groups', 'GET', a)).json()) as {
      items: { id: string }[];
    };
    expect(listed.items).toHaveLength(2);
    expect(listed.items.map((item) => item.id)).toContain(group.id);

    const user = await db.pool.query(
      "SELECT user_id FROM login_methods WHERE external_id = 'groups-a'",
    );
    const channel = await db.pool.query('SELECT id FROM channels WHERE user_id = $1 LIMIT 1', [
      user.rows[0].user_id,
    ]);
    const position = await db.pool.query(
      "INSERT INTO positions (user_id, channel_id, fund_code, shares, total_cost, snapshot_date) VALUES ($1, $2, '000001', 100, 200, '2026-01-01') RETURNING *",
      [user.rows[0].user_id, channel.rows[0].id],
    );
    await request('/v1/watchlist/000001', 'PUT', a);
    await request('/v1/watchlist/000001', 'DELETE', a);
    expect(
      ((await (await request('/v1/watchlist/groups', 'GET', a)).json()) as { items: unknown[] })
        .items,
    ).toContainEqual({ id: group.id, name: '新', codes: ['000001'] });
    expect((await request(`/v1/watchlist/groups/${group.id}`, 'DELETE', a)).status).toBe(204);
    expect(await (await request('/v1/watchlist', 'GET', a)).json()).toEqual({ items: [] });
    expect(
      (await db.pool.query('SELECT * FROM positions WHERE id = $1', [position.rows[0].id])).rows[0],
    ).toEqual(position.rows[0]);
  });
  it('merges watchlists when transferring a login method without positions', async () => {
    const mini = await login('transfer');
    const groupRes = await app.request('/v1/watchlist/groups', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mini}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '转移', codes: ['000001'] }),
    });
    const group = await groupRes.json();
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
    expect(
      await (await app.request('/v1/watchlist/groups', { headers: { Cookie: cookie } })).json(),
    ).toEqual({ items: [group] });
    expect((await request('/v1/watchlist', 'GET', mini)).status).toBe(401);
  });
});
