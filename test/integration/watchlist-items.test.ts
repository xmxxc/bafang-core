import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../../src/app';
import { createDb } from '../../src/db';
import { ChineseTradingCalendar } from '../../src/trading-calendar';
import {
  eastmoneySamples,
  quoteSamples,
  RecordedUpstream,
  sample,
  upstreamDown,
} from '../support/recorded-upstream';
import { createTestSchema, dropTestSchema, type TestSchema } from '../support/test-db';

const watchlist = '/v1/watchlist-items';
const fund = `${watchlist}/fund/110020`;
const index = `${watchlist}/index/000001.SH`;

describe('fund and index watchlist', () => {
  let db: TestSchema;
  let app: App;
  let time: Date;
  let upstream: RecordedUpstream;

  beforeEach(async () => {
    db = await createTestSchema();
    time = new Date('2026-11-06T13:00:00Z');
    upstream = new RecordedUpstream((url) =>
      url.hostname === 'api.fund.eastmoney.com' ? eastmoneySamples(url) : quoteSamples(url),
    );
    app = createApp({
      database: createDb(db.pool),
      clock: { now: () => time },
      tradingCalendar: new ChineseTradingCalendar(),
      upstream,
      wechat: { openid: async (identity) => identity },
    });
  });

  afterEach(async () => {
    if (db) await dropTestSchema(db);
  });

  const request = (path: string, method = 'GET', token?: string) =>
    app.request(path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });

  async function login(identity: string) {
    const response = await app.request('/v1/auth/wechat/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: identity }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
  }

  function quoteFundAt(navDate: string, unitNav: string) {
    const recorded = sample('eastmoney/nav-110020-latest-2026-11-06.json');
    upstream.use(() => recorded.replace('2026-11-06', navDate).replaceAll('1.6804', unitNav));
  }

  it('anchors both kinds with source metadata and projects only funds in the legacy list', async () => {
    expect((await request(watchlist)).status).toBe(401);
    expect((await request(`${watchlist}/index/bad`, 'PUT')).status).toBe(401);
    const owner = await login('owner');
    const other = await login('other');
    expect((await request(`${watchlist}/index/000001`, 'PUT', owner)).status).toBe(400);
    expect((await request(`${watchlist}/fund/000001.SH`, 'PUT', owner)).status).toBe(400);

    const expectedFund = {
      kind: 'fund',
      code: '110020',
      anchorPrice: '1.6804',
      anchorAt: '2026-11-06',
      currentPrice: '1.6804',
      quoteAt: '2026-11-06',
      changeSinceAnchorPercent: '0.00',
    };
    const fundResponses = await Promise.all(
      Array.from({ length: 4 }, () => request(fund, 'PUT', owner)),
    );
    for (const response of fundResponses) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expectedFund);
    }

    const expectedIndex = {
      kind: 'index',
      code: '000001.SH',
      anchorPrice: '3649.18',
      anchorAt: '2026-11-06T08:14:01.000Z',
      currentPrice: '3649.18',
      quoteAt: '2026-11-06T08:14:01.000Z',
      changeSinceAnchorPercent: '0.00',
    };
    const addedIndex = await request(index, 'PUT', owner);
    expect(addedIndex.status).toBe(200);
    expect(await addedIndex.json()).toEqual(expectedIndex);
    expect(await (await request(watchlist, 'GET', owner)).json()).toEqual({
      items: [expectedFund, expectedIndex],
    });
    expect(await (await request('/v1/watchlist', 'GET', owner)).json()).toEqual({
      items: [{ code: '110020' }],
    });

    expect(await (await request(watchlist, 'GET', other)).json()).toEqual({ items: [] });
    expect((await request(`${index}/reanchor`, 'POST', other)).status).toBe(404);
    expect((await request(index, 'DELETE', other)).status).toBe(204);
    expect((await request('/v1/watchlist/110020', 'DELETE', owner)).status).toBe(204);
    expect(await (await request(watchlist, 'GET', owner)).json()).toEqual({
      items: [expectedIndex],
    });
    expect((await request(index, 'DELETE', owner)).status).toBe(204);
    expect((await request(index, 'DELETE', owner)).status).toBe(204);
  });

  it('shares an unanchored legacy record and computes the change after explicit reanchor', async () => {
    const owner = await login('legacy-owner');
    const legacy = await request('/v1/watchlist/110020', 'PUT', owner);
    expect(legacy.status).toBe(204);
    expect(await legacy.text()).toBe('');
    const anchorFields = {
      anchorPrice: null,
      anchorAt: null,
      changeSinceAnchorPercent: null,
    };
    expect(await (await request(fund, 'PUT', owner)).json()).toMatchObject({
      ...anchorFields,
      currentPrice: '1.6804',
      quoteAt: '2026-11-06',
    });
    const anchored = await request(`${fund}/reanchor`, 'POST', owner);
    expect(anchored.status).toBe(200);
    expect(await anchored.json()).toMatchObject({
      anchorPrice: '1.6804',
      anchorAt: '2026-11-06',
      changeSinceAnchorPercent: '0.00',
    });

    time = new Date('2026-11-09T13:00:00Z');
    quoteFundAt('2026-11-09', '1.5964');
    expect(await (await request(fund, 'PUT', owner)).json()).toMatchObject({
      anchorPrice: '1.6804',
      anchorAt: '2026-11-06',
      currentPrice: '1.5964',
      quoteAt: '2026-11-09',
      changeSinceAnchorPercent: '-5.00',
    });
    expect((await request(fund, 'DELETE', owner)).status).toBe(204);
    expect(await (await request('/v1/watchlist', 'GET', owner)).json()).toEqual({ items: [] });
  });

  it('keeps first-add anchors null after an outage and preserves a prior anchor on failed reanchor', async () => {
    const owner = await login('outage-owner');
    upstream.use(upstreamDown());
    const missing = {
      kind: 'fund',
      code: '110020',
      anchorPrice: null,
      anchorAt: null,
      currentPrice: null,
      quoteAt: null,
      changeSinceAnchorPercent: null,
    };
    const added = await request(fund, 'PUT', owner);
    expect(added.status).toBe(200);
    expect(await added.json()).toEqual(missing);

    upstream.use(eastmoneySamples);
    expect(await (await request(fund, 'PUT', owner)).json()).toMatchObject({
      ...missing,
      currentPrice: '1.6804',
      quoteAt: '2026-11-06',
    });
    expect((await request(`${fund}/reanchor`, 'POST', owner)).status).toBe(200);

    time = new Date('2026-11-09T13:00:00Z');
    upstream.use(upstreamDown());
    const failed = await request(`${fund}/reanchor`, 'POST', owner);
    expect(failed.status).toBe(409);
    expect(await failed.json()).toMatchObject({ error: { code: 'upstream_unavailable' } });
    expect(await (await request(watchlist, 'GET', owner)).json()).toEqual({
      items: [{ ...missing, anchorPrice: '1.6804', anchorAt: '2026-11-06' }],
    });

    quoteFundAt('2026-11-05', '1.5964');
    expect((await request(`${fund}/reanchor`, 'POST', owner)).status).toBe(409);
    expect(await (await request(watchlist, 'GET', owner)).json()).toEqual({
      items: [
        {
          ...missing,
          anchorPrice: '1.6804',
          anchorAt: '2026-11-06',
          currentPrice: '1.5964',
          quoteAt: '2026-11-05',
        },
      ],
    });
  });
});
