import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config';
import { WeChatAccessToken } from '../../src/auth/wechat-access-token';
import { HttpWeChatQrCode } from '../../src/auth/wechat-qr';

it.each([undefined, 'trial', 'develop'])(
  'posts the selected QR environment %s with the same login ticket',
  async (choice) => {
    const config = loadConfig({ PGPASSWORD: 'fixture', WECHAT_QR_ENV_VERSION: choice });
    const scene = 'Q'.repeat(32);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'test-token', expires_in: 7200 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])));
    const access = new WeChatAccessToken('app', 'secret', fetcher);
    await new HttpWeChatQrCode(access, fetcher).generate(scene, config.WECHAT_QR_ENV_VERSION);
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({
      scene,
      env_version: choice ?? 'release',
    });
  },
);

it('rejects unknown QR environments at startup', () => {
  expect(() => loadConfig({ PGPASSWORD: 'fixture', WECHAT_QR_ENV_VERSION: 'anything' })).toThrow();
});
