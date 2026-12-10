import { z } from 'zod';
import type { WeChatAccessToken } from './wechat-access-token';

export interface WeChatNicknameCheck {
  check(openid: string, nickname: string): Promise<'pass' | 'rejected'>;
}

const ResponseSchema = z.object({ errcode: z.number().int(), result: z.unknown().optional() });
const ResultSchema = z.object({ suggest: z.enum(['pass', 'review', 'risky']) });

class HttpWeChatNicknameCheck implements WeChatNicknameCheck {
  constructor(
    private readonly accessToken: WeChatAccessToken,
    private readonly fetcher: typeof fetch,
  ) {}

  async check(openid: string, nickname: string): Promise<'pass' | 'rejected'> {
    try {
      const token = await this.accessToken.get();
      const url = new URL('https://api.weixin.qq.com/wxa/msg_sec_check');
      url.searchParams.set('access_token', token);
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ openid, version: 2, scene: 1, content: nickname, nickname }),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      });
      if (response.ok) {
        const { errcode, result } = ResponseSchema.parse(await response.json());
        if (errcode === 87014) return 'rejected';
        if (errcode === 0)
          return ResultSchema.parse(result).suggest === 'pass' ? 'pass' : 'rejected';
        this.accessToken.invalidateOnError(token, errcode);
      }
    } catch {
      // 请求和解析异常可能包含凭据或用户资料，统一抛出固定消息。
    }
    throw new Error('WeChat nickname check unavailable');
  }
}

export function createWeChatNicknameCheck(
  accessToken: WeChatAccessToken | undefined,
  fetcher: typeof fetch = fetch,
): WeChatNicknameCheck | undefined {
  return accessToken && new HttpWeChatNicknameCheck(accessToken, fetcher);
}
