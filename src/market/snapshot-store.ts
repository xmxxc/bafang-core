import { z } from 'zod';
import type { IndexCode } from './indices';
import type { BoardScope, LeaderType } from './board';

export type SnapshotKey =
  `breadth:${BoardScope}` | `leaders:${LeaderType}` | 'industry-fund-flow' | `index:${IndexCode}`;

export const SnapshotSchema = z.object({
  tradeDate: z.iso.date(),
  quoteTime: z.iso.datetime().nullable(),
  collectedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  exchangeTimes: z.array(z.iso.datetime()).optional(),
  payload: z.unknown(),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type SnapshotEntry = readonly [SnapshotKey, Snapshot, invalidVersion?: string];

export interface SnapshotRecord {
  snapshot: Snapshot | null;
  /** Opaque version for replacing exactly the invalid value the collector read. */
  version?: string;
}

export interface SnapshotReader {
  read(keys: readonly SnapshotKey[]): Promise<(SnapshotRecord | null)[]>;
}

export interface SnapshotStore extends SnapshotReader {
  claim(minute: number, token: string): Promise<boolean>;
  publish(token: string, entries: readonly SnapshotEntry[]): Promise<void>;
  release(token: string): Promise<void>;
}

export const emptySnapshotReader: SnapshotReader = {
  read: async (keys) => keys.map(() => null),
};
