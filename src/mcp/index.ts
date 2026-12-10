import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { readRequestBody } from '@modelcontextprotocol/sdk/server/requestBody.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  InitializeRequestSchema,
  JSONRPCMessageSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  McpError,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import type { Env, Hono } from 'hono';
import type { Db } from '../db';
import type { TradingCalendar } from '../trading-calendar';
import { appendPatAudit, authenticatePat, takePatBudget } from '../platform/tokens';
import { registerLedgerTools } from './ledger-tools';
import { registerMarketTools, type MarketToolsDeps } from './market-tools';
import { registerPlanTools } from './plan-tools';
import { toolFailure } from './results';
import { createToolRegistry } from './tools';

const MAX_REQUEST_BYTES = 32 * 1024;
const PAT_HEADER = /^Bearer ([A-Za-z0-9._~-]{1,256})$/i;
// June 2025 removed JSON-RPC batching from Streamable HTTP.
const PROTOCOL_VERSIONS = SUPPORTED_PROTOCOL_VERSIONS.filter((version) => version >= '2025-06-18');

function rpcError(
  status: number,
  code: number,
  message: string,
  headers?: Record<string, string>,
): Response {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code, message } }, { status, headers });
}

type Deps = MarketToolsDeps & {
  database?: Db;
  calendar: TradingCalendar;
  settlementRunMinutes?: readonly number[];
};

export function registerMcp<E extends Env>(app: Hono<E>, { database: db, ...deps }: Deps) {
  const registry = db && createToolRegistry(db, deps.clock);
  if (registry) {
    registerMarketTools(registry, deps);
    registerLedgerTools(registry, { ...deps, db });
    registerPlanTools(registry, { ...deps, db });
  }

  async function handle(request: Request): Promise<Response> {
    // This bearer-only endpoint is for native clients and server-side connectors.
    if (request.headers.has('origin')) {
      return rpcError(403, -32000, 'Origin is not allowed');
    }
    if (request.method !== 'POST') {
      // The POST carries all responses. There is no standalone stream or session to terminate.
      return rpcError(405, -32000, 'Method not allowed', { Allow: 'POST' });
    }
    const secret = PAT_HEADER.exec(request.headers.get('authorization') ?? '')?.[1];
    const unauthorized = () =>
      rpcError(401, -32000, 'A valid personal access token is required', {
        'WWW-Authenticate': 'Bearer realm="bafang-mcp"',
      });
    if (!secret) return unauthorized();
    if (!db || !registry) return rpcError(503, -32000, 'Service unavailable');

    const now = deps.clock.now();
    const pat = await authenticatePat(db, secret, now);
    if (!pat) return unauthorized();
    if (!(await takePatBudget(db, pat.id, now))) {
      const retryAfter = 60 - Math.floor((now.getTime() % 60_000) / 1000);
      return rpcError(429, -32000, 'Token rate limit reached', {
        'Retry-After': String(retryAfter),
      });
    }

    const accept = request.headers.get('accept');
    if (!accept?.includes('application/json') || !accept.includes('text/event-stream')) {
      return rpcError(406, -32000, 'Client must accept application/json and text/event-stream');
    }
    if (!isJsonContentType(request.headers.get('content-type'))) {
      return rpcError(415, -32000, 'Content-Type must be application/json');
    }
    let message: unknown;
    try {
      const body = await readRequestBody(request, MAX_REQUEST_BYTES);
      if (body.tooLarge) return rpcError(413, -32000, 'MCP request exceeds 32 KiB');
      message = JSON.parse(body.text) as unknown;
    } catch {
      return rpcError(400, ErrorCode.ParseError, 'Invalid JSON');
    }
    const envelope = JSONRPCMessageSchema.safeParse(message);
    if (!envelope.success) {
      return rpcError(400, ErrorCode.InvalidRequest, 'Expected one JSON-RPC message');
    }
    const initialize = InitializeRequestSchema.safeParse(message);
    const protocolVersion = request.headers.get('mcp-protocol-version');
    if (initialize.success) {
      const { params } = initialize.data;
      if (!PROTOCOL_VERSIONS.includes(params.protocolVersion)) {
        message = {
          ...envelope.data,
          params: { ...params, protocolVersion: LATEST_PROTOCOL_VERSION },
        };
      }
    } else if (protocolVersion !== null && !PROTOCOL_VERSIONS.includes(protocolVersion)) {
      return rpcError(400, -32000, 'Unsupported MCP protocol version');
    }

    // Keep the SDK's raw validation diagnostics for malformed tool calls out of the response.
    if (
      'id' in envelope.data &&
      'method' in envelope.data &&
      envelope.data.method === 'tools/call' &&
      !CallToolRequestSchema.safeParse(message).success
    ) {
      return Response.json({
        jsonrpc: '2.0',
        id: envelope.data.id,
        error: {
          code: ErrorCode.InvalidParams,
          message: 'Invalid tool call. Expected a tool name and an arguments object.',
        },
      });
    }

    const server = new Server(
      { name: 'bafang-core', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...registry.tools.values()]
        .filter(({ definition }) => pat.scope === 'write' || definition.annotations?.readOnlyHint)
        .map(({ definition }) => definition),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const tool = registry.tools.get(params.name);
      const auditName = tool?.definition.name ?? 'unknown_tool';
      const audit = async (success: boolean) => {
        try {
          await appendPatAudit(db, { tokenId: pat.id, tool: auditName, success }, deps.clock.now());
        } catch {
          console.error('[bafang-core] MCP audit failed');
          throw new McpError(ErrorCode.InternalError, 'Audit unavailable');
        }
      };
      let result;
      try {
        if (!tool || params.task)
          throw new McpError(ErrorCode.InvalidParams, 'Unsupported tool or task mode');
        result = await tool.call(params.arguments, pat);
      } catch (error) {
        await audit(false);
        if (error instanceof McpError) throw error;
        return toolFailure(error);
      }
      if (tool.definition.annotations?.readOnlyHint) await audit(true);
      return result;
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: undefined,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request, { parsedBody: message });
    } finally {
      await server.close();
    }
  }

  app.all('/mcp', async (c) => {
    let response: Response;
    try {
      response = await handle(c.req.raw);
    } catch {
      console.error('[bafang-core] MCP request failed');
      response = rpcError(503, -32000, 'Service unavailable');
    }
    response.headers.set('Cache-Control', 'no-store');
    return response;
  });
}
