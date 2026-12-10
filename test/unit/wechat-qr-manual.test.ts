import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { generateManualQrCode } from '../../src/auth/wechat-qr';

const path = '/v1/auth/wechat/qr';
const json = { 'Content-Type': 'application/json' };

describe('manual QR request contract', () => {
  it('documents an optional request body with manual as the only supported mode', async () => {
    const response = await createApp().request('/v1/openapi');
    const { paths } = (await response.json()) as {
      paths: Record<string, { post: { requestBody: unknown } }>;
    };
    expect(paths[path]?.post.requestBody).toMatchObject({
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { mode: { enum: ['manual'] } },
            additionalProperties: false,
          },
        },
      },
    });
  });

  it.each([
    { method: 'POST' },
    { method: 'POST', headers: json },
    { method: 'POST', headers: json, body: '{}' },
  ])('preserves official mode for %j', async (request) => {
    const response = await createApp().request(path, request);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'wechat_not_configured' } });
  });

  it('selects manual mode without an official QR configuration', async () => {
    const response = await createApp().request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: '{"mode":"manual"}',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'database_unavailable' } });
  });

  it.each([
    '{',
    'null',
    '[]',
    '{"mode":"official"}',
    '{"mode":"manual","url":"https://example.org"}',
  ])('rejects malformed or unsupported JSON %s', async (body) => {
    const response = await createApp().request(path, { method: 'POST', headers: json, body });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'validation_error' } });
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});

it('encodes a URL-safe ticket as PNG and rejects other text', async () => {
  const ticket = 'ABCDEFGHIJKLMNOPQRSTUvwxyz0123_-';
  const image = await generateManualQrCode(ticket);
  expect(image.contentType).toBe('image/png');
  expect(Buffer.from(image.base64, 'base64').subarray(0, 8).toString('hex')).toBe(
    '89504e470d0a1a0a',
  );
  for (const value of [ticket.slice(1), `${ticket}\n`, `https://example.org/${ticket}`]) {
    await expect(generateManualQrCode(value)).rejects.toThrow('Invalid QR login ticket');
  }
});
