import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App, type AppDeps } from '../../src/app';
import { createDb } from '../../src/db';
import type { EmailLoginResponse, MeResponse, WeChatLoginResponse } from '../../src/routes/auth';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

type SessionHeaders = Record<string, string>;

describe('user nickname over HTTP', () => {
  let db: TestSchema;
  let sentCode: string;

  beforeEach(async () => {
    db = await createTestSchema();
  });

  afterEach(async () => {
    if (db) await dropTestSchema(db);
  });

  function app(wechatNickname?: AppDeps['wechatNickname']) {
    return createApp({
      database: createDb(db.pool),
      clock: { now: () => new Date('2026-11-06T02:00:00Z') },
      bindCodeSecret: 'nickname-test-binding-secret',
      mailer: {
        async sendVerificationCode(_email, code) {
          sentCode = code;
        },
      },
      wechat: {
        async openid(code) {
          return `openid-${code}`;
        },
      },
      wechatNickname,
    });
  }

  function send(
    target: App,
    path: string,
    method: string,
    body: unknown,
    headers: SessionHeaders = {},
  ) {
    return target.request(path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  }

  async function webLogin(target: App, email = 'web@example.com') {
    const requested = await send(target, '/v1/auth/email/request', 'POST', { email });
    expect(requested.status).toBe(200);
    const response = await send(target, '/v1/auth/email/login', 'POST', {
      email,
      code: sentCode,
      device: 'web',
    });
    expect(response.status).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .find((value) => value.startsWith('bafang_session='))!;
    const body = (await response.json()) as EmailLoginResponse;
    expect(body).toEqual({
      user: { id: expect.any(String) },
      session: { device: 'web', expiresAt: '2026-12-06T02:00:00.000Z' },
      token: null,
    });
    return { id: body.user.id, headers: { Cookie: cookie.split(';')[0]! } };
  }

  async function miniLogin(target: App, code: string) {
    const response = await send(target, '/v1/auth/wechat/login', 'POST', { code });
    expect(response.status).toBe(200);
    const body = (await response.json()) as WeChatLoginResponse;
    expect(body).toEqual({
      user: { id: expect.any(String) },
      session: { device: 'miniprogram', expiresAt: '2026-12-06T02:00:00.000Z' },
      token: expect.any(String),
    });
    return { id: body.user.id, headers: { Authorization: `Bearer ${body.token}` } };
  }

  async function bind(target: App, headers: SessionHeaders, code: string) {
    const generated = await target.request('/v1/auth/bind-code', { method: 'POST', headers });
    expect(generated.status).toBe(201);
    const { code: bindCode } = (await generated.json()) as { code: string };
    const response = await send(target, '/v1/auth/wechat/bind', 'POST', { code, bindCode });
    expect(response.status).toBe(200);
    const body = (await response.json()) as WeChatLoginResponse;
    return { id: body.user.id, headers: { Authorization: `Bearer ${body.token}` } };
  }

  const put = (target: App, body: unknown, headers: SessionHeaders = {}) =>
    send(target, '/v1/me/nickname', 'PUT', body, headers);

  async function profile(target: App, headers: SessionHeaders) {
    const response = await target.request('/v1/me', { headers });
    expect(response.status).toBe(200);
    return ((await response.json()) as MeResponse).user;
  }

  async function expectError(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }

  it('keeps the prompt pending until an email-only user explicitly skips with no checker', async () => {
    const target = app();
    const web = await webLogin(target);
    expect(await profile(target, web.headers)).toEqual({
      id: web.id,
      nickname: null,
      nicknamePromptPending: true,
    });
    await expectError(
      await put(target, { nickname: '小明' }, web.headers),
      409,
      'nickname_wechat_required',
    );

    const skipped = await put(target, { nickname: null }, web.headers);
    expect(skipped.status).toBe(200);
    const expected = { id: web.id, nickname: null, nicknamePromptPending: false };
    expect(await skipped.json()).toEqual({ user: expected });
    expect(await profile(target, web.headers)).toEqual(expected);
  });

  it('authenticates before reading the body and rejects malformed or unexpected input before moderation', async () => {
    const check = vi
      .fn<NonNullable<AppDeps['wechatNickname']>['check']>()
      .mockResolvedValue('pass');
    const target = app({ check });
    const invalidJson = { method: 'PUT', body: '{' };
    await expectError(
      await target.request('/v1/me/nickname', {
        ...invalidJson,
        headers: { 'Content-Type': 'application/json' },
      }),
      401,
      'unauthorized',
    );
    const mini = await miniLogin(target, 'validation');
    await expectError(
      await target.request('/v1/me/nickname', {
        ...invalidJson,
        headers: { ...mini.headers, 'Content-Type': 'application/json' },
      }),
      400,
      'validation_error',
    );
    for (const body of [
      {},
      null,
      { nickname: 123 },
      { nickname: ' \u3000' },
      { nickname: '🐈'.repeat(21) },
      { nickname: '小\t明' },
      { nickname: '小\u0085明' },
      { nickname: '\n小明' },
      { nickname: '\ud800' },
      { nickname: '小明', userId: 'other-id', openid: 'other-openid' },
    ]) {
      await expectError(await put(target, body, mini.headers), 400, 'validation_error');
    }
    expect(check).not.toHaveBeenCalled();
    expect(await profile(target, mini.headers)).toEqual({
      id: mini.id,
      nickname: null,
      nicknamePromptPending: true,
    });
  });

  it('shares trimmed nicknames and skips across devices while keeping users separate', async () => {
    const check = vi
      .fn<NonNullable<AppDeps['wechatNickname']>['check']>()
      .mockResolvedValue('pass');
    const target = app({ check });
    const web = await webLogin(target);
    const mini = await bind(target, web.headers, 'linked');
    const other = await miniLogin(target, 'other');
    expect(mini.id).toBe(web.id);
    expect(other.id).not.toBe(web.id);

    const nickname = `${'🐈'.repeat(18)} 小`;
    const saved = await put(target, { nickname: `  ${nickname}\u3000` }, web.headers);
    expect(saved.status).toBe(200);
    const expected = { id: web.id, nickname, nicknamePromptPending: false };
    expect(await saved.json()).toEqual({ user: expected });
    expect(await profile(target, mini.headers)).toEqual(expected);
    expect(await profile(target, other.headers)).toEqual({
      id: other.id,
      nickname: null,
      nicknamePromptPending: true,
    });

    expect((await put(target, { nickname }, other.headers)).status).toBe(200);
    expect(check.mock.calls).toEqual([
      ['openid-linked', nickname],
      ['openid-other', nickname],
    ]);
    expect((await put(target, { nickname: null }, mini.headers)).status).toBe(200);
    expect(await profile(target, web.headers)).toEqual({ ...expected, nickname: null });
    expect(await profile(target, other.headers)).toEqual({ ...expected, id: other.id });
    expect(check).toHaveBeenCalledTimes(2);

    const nextMini = await miniLogin(target, 'linked');
    expect(await profile(target, nextMini.headers)).toEqual({ ...expected, nickname: null });
  });

  it('keeps the prompt pending on rejection or outage and saves upon a successful retry', async () => {
    const check = vi
      .fn<NonNullable<AppDeps['wechatNickname']>['check']>()
      .mockResolvedValueOnce('rejected')
      .mockRejectedValueOnce(new Error('private upstream context'))
      .mockResolvedValueOnce('pass')
      .mockResolvedValueOnce('rejected');
    const target = app({ check });
    const mini = await miniLogin(target, 'retry');
    const body = { nickname: '小明' };
    const pending = { id: mini.id, nickname: null, nicknamePromptPending: true };

    await expectError(await put(app(), body, mini.headers), 503, 'nickname_check_unavailable');
    await expectError(await put(target, body, mini.headers), 422, 'nickname_rejected');
    expect(await profile(target, mini.headers)).toEqual(pending);
    const unavailable = await put(target, body, mini.headers);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      error: { code: 'nickname_check_unavailable', message: '昵称审核暂不可用，请稍后重试' },
    });
    expect(await profile(target, mini.headers)).toEqual(pending);

    expect((await put(target, body, mini.headers)).status).toBe(200);
    await expectError(
      await put(target, { nickname: '大明' }, mini.headers),
      422,
      'nickname_rejected',
    );
    expect(await profile(target, mini.headers)).toEqual({
      id: mini.id,
      ...body,
      nicknamePromptPending: false,
    });
  });

  it.each([
    { currentSkips: false, sourceNickname: '小明', expectedNickname: '小明' },
    { currentSkips: false, sourceNickname: null, expectedNickname: null },
    { currentSkips: true, sourceNickname: '小明', expectedNickname: null },
  ])(
    'keeps the current choice or inherits a completed choice when binding ($currentSkips, $sourceNickname)',
    async ({ currentSkips, sourceNickname, expectedNickname }) => {
      const check = vi
        .fn<NonNullable<AppDeps['wechatNickname']>['check']>()
        .mockResolvedValue('pass');
      const target = app({ check });
      const web = await webLogin(target);
      const mini = await miniLogin(target, 'merge-source');
      if (currentSkips)
        expect((await put(target, { nickname: null }, web.headers)).status).toBe(200);
      expect((await put(target, { nickname: sourceNickname }, mini.headers)).status).toBe(200);

      const linked = await bind(target, web.headers, 'merge-source');
      const expected = { id: web.id, nickname: expectedNickname, nicknamePromptPending: false };
      expect(await profile(target, linked.headers)).toEqual(expected);
      expect(await profile(target, web.headers)).toEqual(expected);
      expect((await target.request('/v1/me', { headers: mini.headers })).status).toBe(401);
    },
  );

  it('discards an approval if the linked login method is removed and relinked during moderation', async () => {
    const check = vi
      .fn<NonNullable<AppDeps['wechatNickname']>['check']>()
      .mockResolvedValue('pass');
    const target = app({ check });
    const web = await webLogin(target);
    await bind(target, web.headers, 'relinked');
    check.mockImplementationOnce(async () => {
      const unlinked = await target.request('/v1/me/login-methods/wechat', {
        method: 'DELETE',
        headers: web.headers,
      });
      expect(unlinked.status).toBe(204);
      await bind(target, web.headers, 'relinked');
      return 'pass';
    });

    await expectError(
      await put(target, { nickname: '小明' }, web.headers),
      409,
      'nickname_wechat_required',
    );
    expect(await profile(target, web.headers)).toEqual({
      id: web.id,
      nickname: null,
      nicknamePromptPending: true,
    });
    expect((await put(target, { nickname: '小明' }, web.headers)).status).toBe(200);
  });

  it('discards an approval if the user is merged during moderation', async () => {
    const check = vi.fn<NonNullable<AppDeps['wechatNickname']>['check']>();
    const target = app({ check });
    const web = await webLogin(target);
    const mini = await miniLogin(target, 'merging');
    check.mockImplementationOnce(async () => {
      await bind(target, web.headers, 'merging');
      return 'pass';
    });

    await expectError(await put(target, { nickname: '小明' }, mini.headers), 401, 'unauthorized');
    expect(await profile(target, web.headers)).toEqual({
      id: web.id,
      nickname: null,
      nicknamePromptPending: true,
    });
  });
});
