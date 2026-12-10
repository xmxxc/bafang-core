import type { QdiiValuationProvider } from './qdii-estimates';
import { UpstreamError, type UpstreamFetcher } from './upstream';

/** Queries the fixed, administrator-configured endpoint for the exact fund share. */
export function createHttpQdiiValuationProvider(
  upstream: UpstreamFetcher,
  endpoint: URL,
): QdiiValuationProvider {
  const configuredUrl = endpoint.href;
  return async ({ code, tradeDate, asOf, signal }) => {
    const url = new URL(configuredUrl);
    url.search = new URLSearchParams({ code, tradeDate, asOf: asOf.toISOString() }).toString();
    const text = await upstream.fetchText({
      url: url.href,
      referer: url.origin,
      headers: { Accept: 'application/json' },
      encoding: 'utf-8',
      redirect: 'manual',
      maxBodyBytes: 16 * 1024,
      signal,
    });
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new UpstreamError('bad_response', 'QDII upstream returned invalid JSON');
    }
  };
}
