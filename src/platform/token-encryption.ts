import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const algorithm = 'aes-256-gcm';
const ivLength = 12;
const authTagLength = 16;

export function parseAccessTokenEncryptionKey(value: string | undefined): Buffer | undefined {
  const hex = value?.trim();
  return hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : undefined;
}

function associatedData(userId: string, tokenId: string) {
  return Buffer.from(`bafang-access-token:v1:${userId}:${tokenId}`);
}

export function encryptAccessToken(token: string, key: Buffer, userId: string, tokenId: string) {
  const iv = randomBytes(ivLength);
  const cipher = createCipheriv(algorithm, key, iv, { authTagLength });
  cipher.setAAD(associatedData(userId, tokenId));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function decryptAccessToken(
  encrypted: string,
  key: Buffer,
  userId: string,
  tokenId: string,
) {
  const payload = Buffer.from(encrypted, 'base64url');
  const ciphertextOffset = ivLength + authTagLength;
  if (payload.length <= ciphertextOffset || payload.toString('base64url') !== encrypted) {
    throw new Error('Invalid encrypted access token');
  }
  const decipher = createDecipheriv(algorithm, key, payload.subarray(0, ivLength), {
    authTagLength,
  });
  decipher.setAAD(associatedData(userId, tokenId));
  decipher.setAuthTag(payload.subarray(ivLength, ciphertextOffset));
  return Buffer.concat([
    decipher.update(payload.subarray(ciphertextOffset)),
    decipher.final(),
  ]).toString('utf8');
}
