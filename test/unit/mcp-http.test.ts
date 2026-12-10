import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../../src/db';
import { registerMcp } from '../../src/mcp';
import { createEstimateService } from '../../src/market/estimates';
import { createFundService } from '../../src/market/funds';
import { createHoldingsService } from '../../src/market/holdings';
import { createIndexService } from '../../src/market/indices';
import { createNavService } from '../../src/market/nav';
import { appendPatAudit, authenticatePat, takePatBudget } from '../../src/platform/tokens';
import { ChineseTradingCalendar, HongKongTradingCalendar } from '../../src/trading-calendar';
import { eastmoneySamples, RecordedUpstream } from '../support/recorded-upstream';

vi.mock('../../src/platform/tokens', () => ({
  authenticatePat: vi.fn(),
  takePatBudget: vi.fn(),
  appendPatAudit: vi.fn(),
}));

const url = new URL('http://core.test/mcp');
const token = 'test-pat';
const pat = {
  id: '621874f0-3899-424e-8846-cc06efc7002b',
  userId: '43a47d95-7e58-467c-91a1-57c1e0ab098b',
  scope: 'read' as const,
  name: 'Test token',
};
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json',
};
const initialize = {
  protocolVersion: LATEST_PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: 'integration-client', version: '1.0.0' },
};

describe('MCP Streamable HTTP transport', () => {
  let pool: Pool;
  let app: Hono;
  let now: string;

  function send(body: string, additionalHeaders: Record<string, string> = {}) {
    return app.request(url.toString(), {
      method: 'POST',
      headers: { ...headers, ...additionalHeaders },
      body,
    });
  }

  function rpc(method: string, params?: object) {
    return send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(authenticatePat).mockImplementation(async (_db, secret) =>
      secret === token ? pat : null,
    );
    vi.mocked(takePatBudget).mockResolvedValue(true);
    vi.mocked(appendPatAudit).mockResolvedValue(undefined);

    // The transport tests use a real Hono router and SDK with a recorded market backend.
    // The pool is lazy; these requests never execute a PostgreSQL query.
    pool = new Pool();
    const database = createDb(pool);
    now = '2026-11-06T02:00:00Z';
    const clock = { now: () => new Date(now) };
    const calendar = new ChineseTradingCalendar([], [2026]);
    const upstream = new RecordedUpstream((url) => {
      if (url.searchParams.get('fundCode') === '017641') {
        return '{"ErrCode":0,"Data":{"LSJZList":[{"FSRQ":"2026-11-09","DWJZ":"2.0000"}]}}';
      }
      return eastmoneySamples(url);
    });
    const funds = createFundService({ upstream, clock });
    const holdings = createHoldingsService({ upstream, clock, calendar });
    const nav = createNavService({ upstream, clock, calendar });
    const estimates = createEstimateService({ upstream, clock, calendar, funds, holdings, nav });
    const indices = createIndexService({
      upstream,
      clock,
      calendar,
      hkCalendar: new HongKongTradingCalendar(),
    });
    app = new Hono();
    registerMcp(app, { database, clock, calendar, funds, holdings, nav, estimates, indices });
  });

  afterEach(async () => pool.end());

  it('keeps the QDII decision and official NAV on the MCP item', async () => {
    now = '2026-11-10T16:10:00Z'; // 00:10 Shanghai, 11:10 New York
    const response = await rpc('tools/call', {
      name: 'fund_estimates',
      arguments: { codes: ['017641', '017641'] },
    });
    expect(await response.json()).toMatchObject({
      result: {
        structuredContent: {
          time: '2026-11-10T16:10:00.000Z',
          items: [
            {
              code: '017641',
              status: 'unavailable',
              estimate: null,
              unavailableReason: 'valuation_source_unconfigured',
              latestNav: { navDate: '2026-11-09', unitNav: '2.0000' },
              qdii: {
                shareCurrency: 'CNY',
                benchmarkMarketStatus: 'trading',
                valuationNavDate: '2026-11-10',
                shanghaiDate: '2026-11-11',
              },
            },
          ],
        },
      },
    });
  });

  it('negotiates with the official client, filters read scope and runs a real market read', async () => {
    const client = new Client({ name: 'official-client-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: headers.Authorization } },
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });
    try {
      await client.connect(transport);
      expect(client.getServerCapabilities()).toEqual({ tools: {} });
      expect(transport.sessionId).toBeUndefined();
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('fund_search');
      expect(tools.map((tool) => tool.name)).not.toContain('trade_record');
      const result = await client.callTool({ name: 'fund_search', arguments: { q: '000001' } });
      expect(result.structuredContent).toMatchObject({ items: [{ code: '000001' }] });
      expect(authenticatePat).toHaveBeenCalledTimes(4); // initialize, initialized, list, call
      expect(takePatBudget).toHaveBeenCalledTimes(4);
      expect(appendPatAudit).toHaveBeenCalledWith(
        expect.anything(),
        { tokenId: pat.id, tool: 'fund_search', success: true },
        expect.any(Date),
      );
    } finally {
      await client.close();
    }
  });

  it('validates the transport and rejects unauthenticated calls, forged origins and batches', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: initialize,
    });
    const response = await send(body);
    expect(response.status).toBe(200);
    expect(response.headers.get('Mcp-Session-Id')).toBeNull();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      result: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} } },
    });
    expect(
      await (await rpc('initialize', { ...initialize, protocolVersion: '2025-03-26' })).json(),
    ).toMatchObject({ result: { protocolVersion: LATEST_PROTOCOL_VERSION } });
    expect(
      (
        await send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
          'MCP-Protocol-Version': '2025-03-26',
        })
      ).status,
    ).toBe(400);
    for (const method of ['GET', 'DELETE']) {
      const unsupported = await app.request(url.toString(), { method, headers });
      expect(unsupported.status).toBe(405);
      expect(unsupported.headers.get('Allow')).toBe('POST');
    }
    expect((await send(body, { Origin: 'https://browser.test' })).status).toBe(403);
    expect((await send(body, { Authorization: '', Cookie: 'bafang_session=web' })).status).toBe(
      401,
    );
    expect((await send(body, { Authorization: 'Bearer session' })).status).toBe(401);
    expect((await send(body, { Accept: 'application/json' })).status).toBe(406);
    expect((await send('invalid type', { 'Content-Type': 'text/html' })).status).toBe(415);
    expect((await send(' '.repeat(32_769))).status).toBe(413);
    expect(await (await send('{')).json()).toMatchObject({ error: { code: -32700 } });
    expect(await (await send(`[${body}]`)).json()).toMatchObject({ error: { code: -32600 } });
    expect(await (await rpc('unknown/method')).json()).toMatchObject({ error: { code: -32601 } });
    expect((await send('{"jsonrpc":"2.0","method":"notifications/initialized"}')).status).toBe(202);
  });

  it('uses standard error codes, guards write scope and audits only fixed names', async () => {
    const forbidden = await rpc('tools/call', {
      name: 'watchlist_add',
      arguments: { code: '000001', requestId: 'read-scope-write' },
    });
    expect(await forbidden.json()).toMatchObject({
      result: { isError: true, structuredContent: { error: { code: 'write_scope_required' } } },
    });
    const invalid = await rpc('tools/call', {
      name: 'fund_search',
      arguments: { q: '000001', url: 'https://example.test' },
    });
    expect(await invalid.json()).toMatchObject({ error: { code: -32602 } });
    const unsupported = await rpc('tools/call', { name: 'secret-in-unrecognized-name' });
    expect(await unsupported.json()).toMatchObject({ error: { code: -32602 } });
    expect(appendPatAudit).toHaveBeenLastCalledWith(
      expect.anything(),
      { tokenId: pat.id, tool: 'unknown_tool', success: false },
      expect.any(Date),
    );
    vi.mocked(takePatBudget).mockResolvedValueOnce(false);
    const limited = await rpc('tools/list');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
  });
});
