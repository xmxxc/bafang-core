import { z } from 'zod';
import { SystemClock, type Clock } from '../clock';
import type { Config } from '../config';

const TokenSchema = z.object({
  access_token: z.string().min(1).max(2048).regex(/^\S+$/),
  expires_in: z.number().int().positive().max(86400),
  errcode: z.literal(0).optional(),
});

/** 小程序码和内容安全检查共用缓存及正在进行的令牌请求。 */
export class WeChatAccessToken {
  private cached: { token: string; refreshAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly clock: Clock = new SystemClock(),
  ) {}

  async get(): Promise<string> {
    if (this.cached && this.clock.now().getTime() < this.cached.refreshAt) return this.cached.token;
    if (this.pending) return this.pending;
    this.pending = this.fetchAccessToken();
    try {
      return await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  invalidateOnError(token: string, errcode: unknown): void {
    // 延迟到达的旧令牌错误不能清除已刷新的令牌。
    if (
      this.cached?.token === token &&
      (errcode === 40001 || errcode === 40014 || errcode === 42001)
    ) {
      this.cached = undefined;
    }
  }

  private async fetchAccessToken(): Promise<string> {
    const requestedAt = this.clock.now().getTime();
    const url = new URL('https://api.weixin.qq.com/cgi-bin/token');
    url.search = new URLSearchParams({
      grant_type: 'client_credential',
      appid: this.appId,
      secret: this.appSecret,
    }).toString();
    try {
      const response = await this.fetcher(url, {
        method: 'GET',
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('WeChat token request failed');
      const result = TokenSchema.parse(await response.json());
      const ttlMs = result.expires_in * 1000;
      // 提前 10%（最多 60 秒）刷新。
      this.cached = {
        token: result.access_token,
        refreshAt: requestedAt + ttlMs - Math.min(60_000, ttlMs * 0.1),
      };
      return result.access_token;
    } catch {
      throw new Error('WeChat token request failed');
    }
  }
}

export function createWeChatAccessToken(config: Config): WeChatAccessToken | undefined {
  const appId = config.WECHAT_APP_ID?.trim();
  const appSecret = config.WECHAT_APP_SECRET?.trim();
  return appId && appSecret ? new WeChatAccessToken(appId, appSecret) : undefined;
}
