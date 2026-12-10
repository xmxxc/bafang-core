import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import {
  appendPatAudit,
  authenticatePat,
  purgePatAudits,
  takePatBudget,
} from '../../src/platform/tokens';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

const path = '/v1/me/access-tokens';
const initialTime = '2026-12-10T12:00:00.000Z';

interface IssuedToken {
  token: string;
  item: { id: string };
}

it('在无数据库时仍注册管理路由和网页 Cookie 安全声明', async () => {
  const app = createApp();
  expect((await app.request(path)).status).toBe(503);
  expect((await app.request(`${path}/${randomUUID()}`, { method: 'DELETE' })).status).toBe(503);
  const document = (await (await app.request('/v1/openapi')).json()) as {
    paths: Record<string, Record<string, { security: unknown }>>;
  };
  expect(document.paths[path]?.get?.security).toEqual([{ SessionCookie: [] }]);
  expect(document.paths[path]?.post?.security).toEqual([{ SessionCookie: [] }]);
  expect(document.paths[`${path}/{id}`]?.delete?.security).toEqual([{ SessionCookie: [] }]);
});

describe('访问令牌', () => {
  let db: TestSchema | undefined;
  let app: App;
  let emailCode: string;
  let now: Date;

  beforeEach(async () => {
    db = await createTestSchema();
    now = new Date(initialTime);
    app = createApp({
      database: createDb(db.pool),
      clock: { now: () => now },
      mailer: {
        async sendVerificationCode(_email, code) {
          emailCode = code;
        },
      },
      wechat: { openid: async (code) => code },
    });
  });

  afterEach(async () => {
    if (db) await dropTestSchema(db);
    db = undefined;
  });

  async function login(email: string) {
    const requested = await app.request('/v1/auth/email/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    expect(requested.status).toBe(200);
    const response = await app.request('/v1/auth/email/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code: emailCode, device: 'web' }),
    });
    expect(response.status).toBe(200);
    return response.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  function createToken(cookie: string, body: { name: string; scope?: string }) {
    return app.request(path, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function issue(cookie: string, name: string, scope?: 'read' | 'write') {
    const response = await createToken(cookie, { name, scope });
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return (await response.json()) as IssuedToken;
  }

  it('只允许网页 Cookie 会话管理令牌', async () => {
    expect((await app.request(path)).status).toBe(401);
    expect((await app.request(`${path}/${randomUUID()}`, { method: 'DELETE' })).status).toBe(401);
    const miniLogin = await app.request('/v1/auth/wechat/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'mini-pat' }),
    });
    expect(miniLogin.status).toBe(200);
    const { token: miniToken } = (await miniLogin.json()) as { token: string };
    expect(
      (await app.request(path, { headers: { Authorization: `Bearer ${miniToken}` } })).status,
    ).toBe(401);
    expect(
      (await app.request(path, { headers: { Cookie: `bafang_session=${miniToken}` } })).status,
    ).toBe(401);
    const cookie = await login('pat@example.com');
    const webToken = cookie.slice(cookie.indexOf('=') + 1);
    expect(
      (await app.request(path, { headers: { Authorization: `Bearer ${webToken}` } })).status,
    ).toBe(401);
    const list = await app.request(path, { headers: { Cookie: cookie } });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ items: [] });
    const { token } = await issue(cookie, 'client');
    expect(
      (await app.request(path, { headers: { Authorization: `Bearer ${token}` } })).status,
    ).toBe(401);
    expect(
      (await app.request(path, { headers: { Cookie: `bafang_session=${token}` } })).status,
    ).toBe(401);
  });

  it('默认只读，签发时返回一次明文，按所有权查询、撤销和保留元数据', async () => {
    const database = createDb(db!.pool);
    const owner = await login('owner@example.com');
    const other = await login('other@example.com');
    expect((await createToken(owner, { name: ' ', scope: 'read' })).status).toBe(400);
    expect((await createToken(owner, { name: 'client', scope: 'admin' })).status).toBe(400);

    const { token, item } = await issue(owner, '  reader  ');
    expect(/^bafang_pat_[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
    expect(item).toEqual({
      id: item.id,
      name: 'reader',
      scope: 'read',
      createdAt: initialTime,
      lastUsedAt: null,
      revokedAt: null,
    });
    const stored = await db!.pool.query<{ token_hash: string }>(
      'SELECT token_hash FROM access_tokens WHERE id = $1',
      [item.id],
    );
    expect(stored.rows[0]?.token_hash === createHash('sha256').update(token).digest('hex')).toBe(
      true,
    );
    const writer = await issue(owner, 'writer', 'write');
    expect(writer.item).toMatchObject({ name: 'writer', scope: 'write' });
    expect(writer.token === token).toBe(false);
    expect(await authenticatePat(database, 'invalid', now)).toBeNull();
    expect(await authenticatePat(database, `${token.slice(0, -1)}.`, now)).toBeNull();
    expect(await authenticatePat(database, `bafang_pat_${'A'.repeat(43)}`, now)).toBeNull();
    now = new Date('2026-12-10T12:02:00Z');
    const authenticated = await authenticatePat(database, token, now);
    expect(authenticated).toEqual({
      id: item.id,
      userId: expect.any(String),
      name: 'reader',
      scope: 'read',
    });
    const otherList = await app.request(path, { headers: { Cookie: other } });
    expect(await otherList.json()).toEqual({ items: [] });

    const revoke = (cookie: string, id = item.id) =>
      app.request(`${path}/${id}`, { method: 'DELETE', headers: { Cookie: cookie } });
    expect((await revoke(other)).status).toBe(404);
    expect((await revoke(owner, randomUUID())).status).toBe(404);
    expect((await revoke(owner, 'invalid')).status).toBe(400);
    now = new Date('2026-12-10T12:03:00Z');
    const outcomes = await Promise.all(Array.from({ length: 12 }, () => revoke(owner)));
    expect(outcomes.map((response) => response.status)).toEqual(Array(12).fill(204));
    now = new Date('2026-12-10T12:04:00Z');
    expect((await revoke(owner)).status).toBe(204);
    expect(await authenticatePat(database, token, now)).toBeNull();
    expect(await takePatBudget(database, item.id, now)).toBe(false);

    const list = await app.request(path, { headers: { Cookie: owner } });
    expect(list.headers.get('Cache-Control')).toBe('no-store');
    expect(await list.json()).toEqual({
      items: expect.arrayContaining([
        writer.item,
        { ...item, lastUsedAt: '2026-12-10T12:02:00.000Z', revokedAt: '2026-12-10T12:03:00.000Z' },
      ]),
    });
  });

  it('每分钟原子分配 120 次调用额度并独立计数，待删除后立即停止授权', async () => {
    const database = createDb(db!.pool);
    const owner = await login('budget@example.com');
    const primary = await issue(owner, 'primary');
    const secondary = await issue(owner, 'secondary');
    const budget = (id = primary.item.id, time = now) => takePatBudget(database, id, time);
    const results = await Promise.all(Array.from({ length: 145 }, () => budget()));
    expect(results.filter(Boolean)).toHaveLength(120);
    expect(await budget(secondary.item.id)).toBe(true);
    expect(await budget(randomUUID())).toBe(false);
    expect(await budget(primary.item.id, new Date('2026-12-10T12:00:59.999Z'))).toBe(false);
    now = new Date('2026-12-10T12:01:00Z');
    expect(await budget()).toBe(true);
    expect(await budget(primary.item.id, new Date(initialTime))).toBe(false);

    // Set just the marker so this assertion does not depend on privacy bulk revocation.
    const principal = await authenticatePat(database, primary.token, now);
    expect(principal).not.toBeNull();
    await db!.pool.query('UPDATE users SET delete_after = $1 WHERE id = $2', [
      '2026-12-17T12:01:00Z',
      principal!.userId,
    ]);
    expect(await authenticatePat(database, primary.token, now)).toBeNull();
    expect(await budget()).toBe(false);
    expect((await createToken(owner, { name: 'pending' })).status).toBe(403);
  });

  it('只记录工具元数据，清理满 30 天的记录，删除用户时级联清理', async () => {
    const database = createDb(db!.pool);
    const cookie = await login('audit@example.com');
    const { token, item } = await issue(cookie, 'audited');
    await appendPatAudit(
      database,
      { tokenId: item.id, tool: 'positions_list', success: false },
      new Date('2026-11-10T12:00:00Z'),
    );
    await appendPatAudit(
      database,
      { tokenId: item.id, tool: 'trades_list', success: true },
      new Date('2026-11-10T12:00:00.001Z'),
    );
    await purgePatAudits(database, now);
    const audit = await db!.pool.query('SELECT * FROM access_token_audits');
    expect(audit.rows).toEqual([
      {
        id: expect.any(String),
        token_id: item.id,
        tool: 'trades_list',
        success: true,
        occurred_at: new Date('2026-11-10T12:00:00.001Z'),
      },
    ]);
    const principal = await authenticatePat(database, token, now);
    expect(principal).not.toBeNull();
    await db!.pool.query('DELETE FROM users WHERE id = $1', [principal!.userId]);
    expect(await authenticatePat(database, token, now)).toBeNull();
    expect((await db!.pool.query('SELECT id FROM access_tokens')).rows).toEqual([]);
    expect((await db!.pool.query('SELECT id FROM access_token_audits')).rows).toEqual([]);
  });
});
