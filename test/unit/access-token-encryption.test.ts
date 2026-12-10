import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptAccessToken,
  encryptAccessToken,
  parseAccessTokenEncryptionKey,
} from '../../src/platform/token-encryption';
import { testAccessTokenEncryptionKey } from '../support/access-tokens';

const key = parseAccessTokenEncryptionKey(testAccessTokenEncryptionKey)!;
const accountId = randomUUID();
const tokenId = randomUUID();
const token = 'bafang_pat_example';

// The storage boundary authenticates the data even if it was modified in the database.
describe('访问令牌的加密副本', () => {
  it('用同一密钥可重复解密，每次加密使用不同随机 IV', () => {
    const first = encryptAccessToken(token, key, accountId, tokenId);
    const second = encryptAccessToken(token, key, accountId, tokenId);
    expect(first).not.toBe(second);
    expect(decryptAccessToken(first, key, accountId, tokenId)).toBe(token);
    expect(decryptAccessToken(second, key, accountId, tokenId)).toBe(token);
  });

  it('拒绝错误的账户、令牌 ID、密钥和被修改的密文', () => {
    const encrypted = encryptAccessToken(token, key, accountId, tokenId);
    expect(() => decryptAccessToken(encrypted, key, randomUUID(), tokenId)).toThrow();
    expect(() => decryptAccessToken(encrypted, key, accountId, randomUUID())).toThrow();
    const wrongKey = Buffer.from(key);
    wrongKey[0] = key[0]! ^ 1;
    expect(() => decryptAccessToken(encrypted, wrongKey, accountId, tokenId)).toThrow();
    const damaged = Buffer.from(encrypted, 'base64url');
    const last = damaged.length - 1;
    damaged[last] = damaged[last]! ^ 1;
    expect(() =>
      decryptAccessToken(damaged.toString('base64url'), key, accountId, tokenId),
    ).toThrow();
  });

  it.each([undefined, '', 'aa'.repeat(31), 'aa'.repeat(33), `${'a'.repeat(63)}g`])(
    '拒绝缺失或无效的密钥配置',
    (value) => expect(parseAccessTokenEncryptionKey(value)).toBeUndefined(),
  );
});
