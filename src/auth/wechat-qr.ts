import QRCode from 'qrcode';
import type { Clock } from '../clock';
import type { Config } from '../config';
import { createWeChatAccessToken, WeChatAccessToken } from './wechat-access-token';

/** 小程序码生成出口；图片以 base64 返回，测试整体替换该适配器。 */
export interface WeChatQrCode {
  generate(scene: string): Promise<{ contentType: 'image/png' | 'image/jpeg'; base64: string }>;
}

export async function generateManualQrCode(ticketId: string) {
  if (!/^[A-Za-z0-9_-]{32}$/.test(ticketId)) throw new Error('Invalid QR login ticket');
  const image = await QRCode.toBuffer(`bafang:login:v1:${ticketId}`);
  return { contentType: 'image/png' as const, base64: image.toString('base64') };
}

/** 固定 HTTPS 端点、单次 5 秒超时、禁止重定向及自动重试；凭据只留在内存。 */
export class HttpWeChatQrCode implements WeChatQrCode {
  private readonly accessToken: WeChatAccessToken;
  private readonly fetcher: typeof fetch;

  constructor(accessToken: WeChatAccessToken, fetcher?: typeof fetch);
  constructor(appId: string, appSecret: string, fetcher?: typeof fetch, clock?: Clock);
  constructor(
    accessTokenOrAppId: WeChatAccessToken | string,
    appSecretOrFetcher?: string | typeof fetch,
    fetcher: typeof fetch = fetch,
    clock?: Clock,
  ) {
    if (typeof accessTokenOrAppId === 'string') {
      if (typeof appSecretOrFetcher !== 'string') throw new Error('Missing WeChat app secret');
      this.accessToken = new WeChatAccessToken(
        accessTokenOrAppId,
        appSecretOrFetcher,
        fetcher,
        clock,
      );
      this.fetcher = fetcher;
    } else {
      this.accessToken = accessTokenOrAppId;
      this.fetcher = typeof appSecretOrFetcher === 'function' ? appSecretOrFetcher : fetch;
    }
  }

  async generate(scene: string, envVersion: Config['WECHAT_QR_ENV_VERSION'] = 'release') {
    const token = await this.accessToken.get();
    const url = new URL('https://api.weixin.qq.com/wxa/getwxacodeunlimit');
    url.searchParams.set('access_token', token);
    let bytes: Buffer;
    try {
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scene, env_version: envVersion }),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('WeChat QR request failed');
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      throw new Error('WeChat QR request failed');
    }
    if (bytes.length > 2 * 1024 * 1024) throw new Error('WeChat QR image too large');
    let contentType: 'image/png' | 'image/jpeg';
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      contentType = 'image/png';
    else if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
      contentType = 'image/jpeg';
    else {
      // 微信失败时返回 JSON，不能把它作为图片发送。失效凭据只在下一次请求重新获取。
      try {
        const error = JSON.parse(bytes.toString()) as { errcode?: unknown } | null;
        this.accessToken.invalidateOnError(token, error?.errcode);
      } catch {
        /* 非 JSON 的无效图片同样拒绝。 */
      }
      throw new Error('Invalid WeChat QR image');
    }
    return { contentType, base64: bytes.toString('base64') };
  }
}

/** 缺少 AppID/Secret 时不生成官方小程序码。 */
export function createWeChatQrCode(
  config: Config,
  accessToken = createWeChatAccessToken(config),
): WeChatQrCode | undefined {
  if (!accessToken) return undefined;
  const qr = new HttpWeChatQrCode(accessToken);
  return { generate: (scene) => qr.generate(scene, config.WECHAT_QR_ENV_VERSION) };
}
