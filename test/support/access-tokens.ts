import { randomBytes } from 'node:crypto';

export const testAccessTokenEncryptionKey = randomBytes(32).toString('hex');
