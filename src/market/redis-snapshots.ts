import { createClient } from '@redis/client';
import { setTimeout as delay } from 'node:timers/promises';
import { SnapshotSchema, type SnapshotStore } from './snapshot-store';

const PREFIX = 'bafang:public-market:v1:';
const LEASE = PREFIX + 'collector';
const CLAIM = `
  if redis.call('EXISTS', KEYS[1], KEYS[2]) > 0 then return 0 end
  redis.call('SET', KEYS[1], ARGV[1], 'PX', 45000)
  redis.call('SET', KEYS[2], '1', 'EX', 120)
  return 1
`;
const RELEASE = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end
  return 0
`;
const PUBLISH = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  local function canReplace(previous, next)
    if type(previous) ~= 'table' or type(previous.tradeDate) ~= 'string' then return true end
    if previous.tradeDate ~= next.tradeDate then return previous.tradeDate < next.tradeDate end
    if type(previous.exchangeTimes) == 'table' and type(next.exchangeTimes) == 'table' then
      for i, timestamp in ipairs(next.exchangeTimes) do
        if type(previous.exchangeTimes[i]) == 'string' and timestamp < previous.exchangeTimes[i] then
          return false
        end
      end
    end
    if type(previous.quoteTime) == 'string' then
      if type(next.quoteTime) ~= 'string' or next.quoteTime < previous.quoteTime then return false end
      if next.quoteTime > previous.quoteTime then return true end
    elseif type(next.quoteTime) == 'string' then
      return true
    end
    return type(previous.collectedAt) ~= 'string' or next.collectedAt >= previous.collectedAt
  end
  for i = 2, #KEYS do
    local raw = redis.call('GET', KEYS[i])
    local valid, previous = pcall(cjson.decode, raw or '')
    -- ARGV contains the token, all new snapshots, then all rejected versions.
    if not valid or raw == ARGV[i + #KEYS - 1] or canReplace(previous, cjson.decode(ARGV[i])) then
      redis.call('SET', KEYS[i], ARGV[i])
    end
  end
  return 1
`;

export function createRedisSnapshotStore(url: string): SnapshotStore & {
  initialConnection: Promise<void>;
  close(): void;
} {
  const client = createClient({
    url,
    disableOfflineQueue: true,
    // A late reply stays in the client's queue until it arrives or the socket closes.
    commandsQueueMaxLength: 128,
    commandOptions: { timeout: 1_000, rejectInFlight: true },
    socket: {
      connectTimeout: 1_000,
      socketTimeout: 90_000,
      // node-redis otherwise gives up on an idle socket timeout, including a stalled handshake.
      reconnectStrategy: (retries) =>
        Math.min(50 * 2 ** retries, 2_000) + Math.floor(Math.random() * 200),
    },
  });
  // Reconnect automatically. Keep Redis URLs and server errors out of public responses and logs.
  client.on('error', () => {});
  const connected = client.connect().then(
    () => undefined,
    () => undefined,
  );
  return {
    initialConnection: Promise.race([connected, delay(1_500, undefined, { ref: false })]),
    async read(keys) {
      if (keys.length === 0) return [];
      const results = await client.mGet(keys.map((key) => PREFIX + key));
      return results.map((raw) => {
        if (raw === null) return null;
        try {
          return { snapshot: SnapshotSchema.safeParse(JSON.parse(raw)).data ?? null, version: raw };
        } catch {
          return { snapshot: null, version: raw };
        }
      });
    },
    async claim(minute, token) {
      // A timed-out claim may still execute. Only a confirmed owner collects, and Redis
      // expires the lease. PUBLISH and RELEASE both require the current owner's token.
      return (
        (await client.eval(CLAIM, {
          keys: [LEASE, PREFIX + 'minute:' + minute],
          arguments: [token],
        })) === 1
      );
    },
    async publish(token, entries) {
      if (entries.length === 0) return;
      await client.eval(PUBLISH, {
        keys: [LEASE, ...entries.map(([key]) => PREFIX + key)],
        arguments: [
          token,
          ...entries.map(([, snapshot]) => JSON.stringify(snapshot)),
          ...entries.map(([, , invalidVersion]) => invalidVersion ?? ''),
        ],
      });
    },
    async release(token) {
      await client.eval(RELEASE, { keys: [LEASE], arguments: [token] });
    },
    close() {
      if (client.isOpen) client.destroy();
    },
  };
}
