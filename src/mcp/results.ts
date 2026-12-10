import { ChannelError } from '../channels/service';
import { PositionError } from '../positions/service';
import { UpstreamError } from '../market/upstream';
import { AuthError } from '../auth/service';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const MAX_RESULT_BYTES = 256 * 1024;

export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Stable ordering for both the request fingerprint and the replayed text representation. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}

export function toolResult(value: object): CallToolResult & {
  structuredContent: Record<string, unknown>;
} {
  const text = canonicalJson(value);
  if (Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    throw new ToolError('result_too_large', '结果超过大小上限，请缩小查询范围');
  }
  return {
    structuredContent: JSON.parse(text) as Record<string, unknown>,
    content: [{ type: 'text', text }],
  };
}

export function toolFailure(error: unknown): CallToolResult {
  let code: string;
  let message: string;
  if (
    error instanceof ToolError ||
    error instanceof PositionError ||
    error instanceof ChannelError ||
    error instanceof AuthError
  ) {
    ({ code, message } = error);
    if (error instanceof PositionError && code === 'fund_not_found') message = '基金不存在';
  } else if (error instanceof UpstreamError) {
    code = 'upstream_unavailable';
    message = '行情上游暂不可用';
  } else {
    console.error('[bafang-core] MCP tool failed');
    code = 'internal_error';
    message = '内部错误';
  }
  return { ...toolResult({ error: { code, message } }), isError: true };
}
