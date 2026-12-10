import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb, migrateSchema, MIGRATIONS_FOLDER } from '../../src/db';
import {
  appendPatAudit,
  authenticatePat,
  purgePatAudits,
  takePatBudget,
} from '../../src/platform/tokens';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';
import { migrationFolderThrough } from '../support/migrations';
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
  const unavailable = await app.request(`${path}/${randomUUID()}/reveal`, { method: 'POST' });
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get('Cache-Control')).toBe('no-store');
  const document = (await (await app.request('/v1/openapi')).json()) as {
    paths: Record<string, Record<string, { security: unknown }>>;
  };
  expect(document.paths[path]?.get?.security).toEqual([{ SessionCookie: [] }]);
  expect(document.paths[path]?.post?.security).toEqual([{ SessionCookie: [] }]);
  expect(document.paths[`${path}/{id}`]?.delete?.security).toEqual([{ SessionCookie: [] }]);
  expect(document.paths[`${path}/{id}/reveal`]?.post?.security).toEqual([{ SessionCookie: [] }]);
});

describe('访问令牌', () => {
  let db: TestSchema | undefined;
  let app: App;
  let emailCode: string;
  let now: Date;

  beforeEach(async () => {
    db = await createTestSchema();
    now = new Date(initialTime);
    app = makeApp(testAccessTokenEncryptionKey);
  });

  function makeApp(accessTokenEncryptionKey?: string) {
    return createApp({
      accessTokenEncryptionKey,
      database: createDb(db!.pool),
      clock: { now: () => now },
      mailer: {
        async sendVerificationCode(_email, code) {
          emailCode = code;
        },
      },
      wechat: { openid: async (code) => code },
    });
  }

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

  function reveal(id: string, headers?: Record<string, string>) {
    return app.request(`${path}/${id}/reveal`, { method: 'POST', headers });
  }

  function listMcpTools(token: string) {
    return app.request('/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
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
    const { token, item } = await issue(cookie, 'client');
    expect(
      (await app.request(path, { headers: { Authorization: `Bearer ${token}` } })).status,
    ).toBe(401);
    expect(
      (await app.request(path, { headers: { Cookie: `bafang_session=${token}` } })).status,
    ).toBe(401);
    const deniedHeaders: Record<string, string>[] = [
      {},
      { Authorization: `Bearer ${miniToken}` },
      { Cookie: `bafang_session=${miniToken}` },
      { Authorization: `Bearer ${webToken}` },
      { Authorization: `Bearer ${token}` },
      { Cookie: `bafang_session=${token}` },
      { Cookie: cookie, Authorization: `Bearer ${token}` },
    ];
    for (const headers of deniedHeaders) {
      const response = await reveal(item.id, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('默认只读，同一用户可跨网页会话反复查看，撤销后保留元数据', async () => {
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
      revealable: true,
    });
    const stored = await db!.pool.query<{ token_hash: string; encrypted_token: string }>(
      'SELECT token_hash, encrypted_token FROM access_tokens WHERE id = $1',
      [item.id],
    );
    expect(stored.rows[0]?.token_hash === createHash('sha256').update(token).digest('hex')).toBe(
      true,
    );
    const encrypted = stored.rows[0]!.encrypted_token;
    expect(encrypted).toEqual(expect.any(String));
    expect(encrypted).not.toContain(token);
    const otherAccount = await reveal(item.id, { Cookie: other });
    expect(otherAccount.status).toBe(404);
    expect(otherAccount.headers.get('Cache-Control')).toBe('no-store');
    expect((await reveal('invalid', { Cookie: owner })).status).toBe(400);
    now = new Date('2026-12-10T12:01:00Z');
    const secondSession = await login('owner@example.com');
    expect(secondSession).not.toBe(owner);
    // A separate server instance uses the same database and deployment key.
    app = makeApp(testAccessTokenEncryptionKey);
    for (const Cookie of [secondSession, owner, secondSession]) {
      const response = await reveal(item.id, { Cookie });
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ token });
    }
    const activeList = await (await app.request(path, { headers: { Cookie: owner } })).text();
    expect(JSON.parse(activeList)).toEqual({ items: [item] });
    expect(activeList).not.toContain(token);
    expect(activeList).not.toContain(encrypted);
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
    expect((await reveal(item.id, { Cookie: secondSession })).status).toBe(404);
    expect(
      (await db!.pool.query('SELECT encrypted_token FROM access_tokens WHERE id = $1', [item.id]))
        .rows,
    ).toEqual([{ encrypted_token: null }]);

    const list = await app.request(path, { headers: { Cookie: owner } });
    expect(list.headers.get('Cache-Control')).toBe('no-store');
    expect(await list.json()).toEqual({
      items: expect.arrayContaining([
        writer.item,
        {
          ...item,
          lastUsedAt: '2026-12-10T12:02:00.000Z',
          revokedAt: '2026-12-10T12:03:00.000Z',
          revealable: false,
        },
      ]),
    });
  });

  it('从旧版数据库升级后，只有摘要的令牌仍可鉴权', async () => {
    await dropTestSchema(db!);
    db = undefined;
    const oldMigrations = await migrationFolderThrough(17);
    try {
      db = await createTestSchema(oldMigrations);
    } finally {
      await rm(oldMigrations, { recursive: true, force: true });
    }
    app = makeApp(testAccessTokenEncryptionKey);
    const cookie = await login('legacy@example.com');
    const { user } = (await (
      await app.request('/v1/me', { headers: { Cookie: cookie } })
    ).json()) as {
      user: { id: string };
    };
    const token = `bafang_pat_${randomBytes(32).toString('base64url')}`;
    const id = randomUUID();
    await db.pool.query(
      'INSERT INTO access_tokens (id, user_id, name, token_hash) VALUES ($1, $2, $3, $4)',
      [id, user.id, 'legacy', createHash('sha256').update(token).digest('hex')],
    );

    await migrateSchema(db.pool, MIGRATIONS_FOLDER, db.schema);
    const list = await app.request(path, { headers: { Cookie: cookie } });
    expect(await list.json()).toMatchObject({ items: [{ id, revealable: false }] });
    expect((await listMcpTools(token)).status).toBe(200);
    const response = await reveal(id, { Cookie: cookie });
    expect(response.status).toBe(409);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'access_token_not_revealable' } });
  });

  it.each([undefined, 'invalid-key'])('加密密钥未配置或格式错误时拒绝创建和查看', async (key) => {
    const cookie = await login('missing-key@example.com');
    const issued = await issue(cookie, 'existing');
    app = makeApp(key);
    for (const response of [
      await createToken(cookie, { name: 'failed' }),
      await reveal(issued.item.id, { Cookie: cookie }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: {
          code: 'access_token_encryption_not_configured',
          message: expect.stringContaining('ACCESS_TOKEN_ENCRYPTION_KEY'),
        },
      });
    }
    const list = await app.request(path, { headers: { Cookie: cookie } });
    expect(await list.json()).toEqual({ items: [issued.item] });
    expect((await listMcpTools(issued.token)).status).toBe(200);
  });

  it('密文损坏或密钥不匹配时返回通用错误，日志只记录固定消息', async () => {
    const cookie = await login('corrupt@example.com');
    const { item, token } = await issue(cookie, 'client');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      app = makeApp(randomBytes(32).toString('hex'));
      const wrongKey = await reveal(item.id, { Cookie: cookie });
      app = makeApp(testAccessTokenEncryptionKey);
      await db!.pool.query(
        `UPDATE access_tokens SET encrypted_token = '!' || encrypted_token WHERE id = $1`,
        [item.id],
      );
      const damaged = await reveal(item.id, { Cookie: cookie });
      for (const response of [wrongKey, damaged]) {
        expect(response.status).toBe(500);
        expect(response.headers.get('Cache-Control')).toBe('no-store');
        expect(await response.json()).toEqual({
          error: { code: 'internal_error', message: '内部错误' },
        });
      }
      expect(log.mock.calls).toEqual([
        ['[bafang-core] access token management failed'],
        ['[bafang-core] access token management failed'],
      ]);
    } finally {
      log.mockRestore();
    }
    expect((await listMcpTools(token)).status).toBe(200);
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
    expect((await reveal(primary.item.id, { Cookie: owner })).status).toBe(404);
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
