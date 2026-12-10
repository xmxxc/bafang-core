import { expect, it, vi } from 'vitest';
import { createWeChatAccessToken, WeChatAccessToken } from '../../src/auth/wechat-access-token';
import { createWeChatNicknameCheck } from '../../src/auth/wechat-nickname';
import { createWeChatQrCode, HttpWeChatQrCode } from '../../src/auth/wechat-qr';
import { loadConfig } from '../../src/config';

const openid = 'test-openid';
const nickname = '示例昵称';
const accessToken = 'test-access-token';
const appSecret = 'test-app-secret';
const privateDetails = `${openid} ${nickname} ${accessToken} ${appSecret}`;
const unavailable = /^WeChat nickname check unavailable$/;
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6WQAAAAASUVORK5CYII=';
const qrImage = { contentType: 'image/png', base64: png };

const tokenResponse = () => Response.json({ access_token: accessToken, expires_in: 7200 });
const passResponse = () => Response.json({ errcode: 0, result: { suggest: 'pass' } });
const qrResponse = () => new Response(Buffer.from(png, 'base64'));

function createChecker(fetcher: typeof fetch) {
  const provider = new WeChatAccessToken('test-app-id', appSecret, fetcher);
  return createWeChatNicknameCheck(provider, fetcher)!;
}

it('posts a v2 profile moderation request and accepts an explicit pass', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse());
  fetcher.mockResolvedValueOnce(passResponse());

  await expect(createChecker(fetcher).check(openid, nickname)).resolves.toBe('pass');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenNthCalledWith(
    2,
    new URL(`https://api.weixin.qq.com/wxa/msg_sec_check?access_token=${accessToken}`),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.any(String),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    },
  );
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({
    openid,
    version: 2,
    scene: 1,
    content: nickname,
    nickname,
  });
});

it.each([
  {},
  { WECHAT_APP_ID: 'test-app-id' },
  { WECHAT_APP_SECRET: appSecret },
  { WECHAT_APP_ID: 'test-app-id', WECHAT_APP_SECRET: ' ' },
  { WECHAT_APP_ID: ' ', WECHAT_APP_SECRET: appSecret },
])('disables the check when either credential is missing or blank (%j)', (env) => {
  const config = loadConfig({ PGPASSWORD: 'test-password', ...env });
  const provider = createWeChatAccessToken(config);
  const fetcher = vi.fn<typeof fetch>();
  expect(createWeChatNicknameCheck(provider, fetcher)).toBeUndefined();
  expect(createWeChatQrCode(config)).toBeUndefined();
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([
  ['review', { errcode: 0, result: { suggest: 'review' } }],
  ['risky', { errcode: 0, result: { suggest: 'risky' } }],
  ['87014', { errcode: 87014, errmsg: privateDetails }],
])('rejects a sensitive-text result reported as %s', async (_verdict, body) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse());
  fetcher.mockResolvedValueOnce(Response.json(body));
  await expect(createChecker(fetcher).check(openid, nickname)).resolves.toBe('rejected');
});

it.each([
  ['invalid JSON', () => new Response(privateDetails)],
  ['null response', () => Response.json(null)],
  ['missing error code', () => Response.json({ result: { suggest: 'pass' } })],
  ['non-numeric error code', () => Response.json({ errcode: '0', result: { suggest: 'pass' } })],
  ['missing result', () => Response.json({ errcode: 0, suggest: 'pass' })],
  ['unknown suggestion', () => Response.json({ errcode: 0, result: { suggest: privateDetails } })],
  [
    'expired openid even with a pass suggestion',
    () => Response.json({ errcode: 61010, errmsg: privateDetails, result: { suggest: 'pass' } }),
  ],
  ['an unknown upstream error', () => Response.json({ errcode: -1, errmsg: privateDetails })],
  ['an HTTP failure', () => new Response(privateDetails, { status: 503 })],
] as const)('fails closed on %s without exposing request data', async (_name, respond) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse());
  fetcher.mockResolvedValueOnce(respond());
  const check = createChecker(fetcher).check(openid, nickname);
  await expect(check).rejects.toThrow(unavailable);
  await expect(check).rejects.not.toHaveProperty('cause');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('returns unavailable for a token error and acquires a fresh token on the next check', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ errcode: 40013, errmsg: privateDetails }))
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(passResponse());
  const checker = createChecker(fetcher);

  await expect(checker.check(openid, nickname)).rejects.toThrow(unavailable);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(checker.check(openid, nickname)).resolves.toBe('pass');
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('bounds the moderation request with an abort signal and does not retry', async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(5));
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse());
  fetcher.mockImplementationOnce((_input, init) => {
    return new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error(privateDetails)), {
        once: true,
      });
    });
  });

  try {
    await expect(createChecker(fetcher).check(openid, nickname)).rejects.toThrow(unavailable);
    expect(deadline).toHaveBeenNthCalledWith(2, 5_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    deadline.mockRestore();
  }
});

it('does not follow a moderation redirect', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(tokenResponse());
  fetcher.mockResolvedValueOnce(Response.redirect('https://redirect.invalid/'));

  await expect(createChecker(fetcher).check(openid, nickname)).rejects.toThrow(unavailable);
  expect(fetcher.mock.calls[1]?.[1]?.redirect).toBe('error');
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('shares an in-flight token request and caches the result across both adapters', async () => {
  let sendToken!: (response: Response) => void;
  const tokenRequest = new Promise<Response>((resolve) => {
    sendToken = resolve;
  });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/cgi-bin/token') return tokenRequest;
    expect(url.searchParams.get('access_token')).toBe(accessToken);
    return url.pathname === '/wxa/getwxacodeunlimit' ? qrResponse() : passResponse();
  });
  const provider = new WeChatAccessToken('test-app-id', appSecret, fetcher);
  const qr = new HttpWeChatQrCode(provider, fetcher);
  const checker = createWeChatNicknameCheck(provider, fetcher)!;

  const pending = Promise.all([qr.generate('first-qr'), checker.check(openid, nickname)]);
  sendToken(tokenResponse());
  await expect(pending).resolves.toEqual([qrImage, 'pass']);
  await expect(qr.generate('second-qr')).resolves.toEqual(qrImage);
  await expect(checker.check(openid, nickname)).resolves.toBe('pass');

  expect(fetcher).toHaveBeenCalledTimes(5);
  const paths = fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname);
  expect(paths.filter((path) => path === '/cgi-bin/token')).toHaveLength(1);
});

it('refreshes the shared token on the next QR request after moderation reports an expired token', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(tokenResponse())
    .mockResolvedValueOnce(Response.json({ errcode: 42001, result: { suggest: 'pass' } }))
    .mockResolvedValueOnce(Response.json({ access_token: 'renewed-token', expires_in: 7200 }))
    .mockResolvedValueOnce(qrResponse());
  const provider = new WeChatAccessToken('test-app-id', appSecret, fetcher);
  const checker = createWeChatNicknameCheck(provider, fetcher)!;
  const qr = new HttpWeChatQrCode(provider, fetcher);

  await expect(checker.check(openid, nickname)).rejects.toThrow(unavailable);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await expect(qr.generate('next-qr')).resolves.toEqual(qrImage);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(new URL(String(fetcher.mock.calls[2]?.[0])).pathname).toBe('/cgi-bin/token');
  expect(new URL(String(fetcher.mock.calls[3]?.[0])).searchParams.get('access_token')).toBe(
    'renewed-token',
  );
});

it('keeps early refresh for standalone QR callers supplying credentials and a clock', async () => {
  let now = 0;
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ access_token: accessToken, expires_in: 120 }))
    .mockResolvedValueOnce(qrResponse())
    .mockResolvedValueOnce(qrResponse())
    .mockResolvedValueOnce(Response.json({ access_token: 'renewed-token', expires_in: 120 }))
    .mockResolvedValueOnce(qrResponse());
  const qr = new HttpWeChatQrCode('test-app-id', appSecret, fetcher, { now: () => new Date(now) });

  await expect(qr.generate('first')).resolves.toEqual(qrImage);
  now = 107_999;
  await expect(qr.generate('cached')).resolves.toEqual(qrImage);
  expect(fetcher).toHaveBeenCalledTimes(3);
  now = 108_000;
  await expect(qr.generate('refreshed')).resolves.toEqual(qrImage);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(new URL(String(fetcher.mock.calls[4]?.[0])).searchParams.get('access_token')).toBe(
    'renewed-token',
  );
});
