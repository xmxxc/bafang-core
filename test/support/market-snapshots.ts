import type { Snapshot, SnapshotKey, SnapshotStore } from '../../src/market/snapshot-store';

export function memoryMarketSnapshots(): SnapshotStore {
  const snapshots = new Map<SnapshotKey, Snapshot>();
  let current: string | undefined;
  let lastMinute: number | undefined;
  return {
    read: async (keys) =>
      keys.map((key) => {
        const snapshot = snapshots.get(key);
        return snapshot ? { snapshot } : null;
      }),
    async claim(minute, token) {
      if (current || lastMinute === minute) return false;
      current = token;
      lastMinute = minute;
      return true;
    },
    async publish(token, entries) {
      if (token !== current) throw new Error('collector lease lost');
      for (const [key, snapshot] of entries) snapshots.set(key, snapshot);
    },
    async release(token) {
      if (token === current) current = undefined;
    },
  };
}
