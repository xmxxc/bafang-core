import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, max, sql } from 'drizzle-orm';
import type { SessionInfo } from '../auth/service';
import { shanghaiDate, type Clock } from '../clock';
import type { Db } from '../db';
import { channels, positions, sessions, trades, users, watchlistItems } from '../db/schema';
import { divide, fixedFromDb, formatFixed, multiply, parseFixed } from '../fixed-point';
import type { FundDetail, FundService } from '../market/funds';
import { UpstreamError } from '../market/upstream';
import type { TradingCalendar } from '../trading-calendar';
import { nominalDate } from './plan-calendar';
import { recurringPlans, validFrequencyDay } from './plan-schema';
import {
  importBatches,
  importKinds,
  importRecords,
  type CompleteRecord,
  type ImportEnvelope,
  type ImportKind,
  type ImportReport,
} from './import-schema';
import { PositionError } from '../positions/service';
import { linkPendingSwitchIns } from '../positions/switch-targets';
import { WatchlistAssetSchema } from '../routes/watchlist-items';
import { AuthError } from '../auth/service';

type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
type ImportDeps = { db: Db; clock: Clock; calendar: TradingCalendar; funds: FundService };
type Accepted = ImportReport['accepted'][number];
type Problem = ImportReport['conflicts'][number];
type Identity = Pick<Accepted, 'kind' | 'externalId'>;
type Effect = () => Promise<void>;
type FundRules = Map<string, FundDetail['settlement'] | null>;

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function fixed(value: string, scale: number) {
  return formatFixed(fixedFromDb(value, scale));
}

function duplicateKeys(keys: Iterable<string>) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

function conflict(message: string): never {
  throw new PositionError('validation_error', message, 409);
}

function dayInShanghai(day: string) {
  return new Date(`${day}T00:00:00+08:00`);
}

function recomputeDates(
  submittedDate: string,
  beforeCutoff: boolean,
  tPlusN: number,
  calendar: TradingCalendar,
): { applicationDate: string; settlementDate: string } | null {
  if (tPlusN < 0 || tPlusN > 30 || !Number.isInteger(tPlusN)) return null;
  let day = dayInShanghai(submittedDate);
  let applicationDate: string | null = null;
  for (let offset = 0; offset < 366; offset++) {
    const date = shanghaiDate(day);
    if (date.length !== 10 || !calendar.hasCoverage?.(day)) return null;
    if ((offset > 0 || beforeCutoff) && calendar.isTradingDay(day)) {
      applicationDate ??= date;
      if (tPlusN-- === 0) return { applicationDate, settlementDate: date };
    }
    day = new Date(day.getTime() + 86_400_000);
  }
  return null;
}

async function lockOwner(tx: Transaction, auth: SessionInfo, clock: Clock) {
  const [owner] = await tx
    .select({ deleteAfter: users.deleteAfter })
    .from(users)
    .where(eq(users.id, auth.userId))
    .for('update');
  if (owner && !owner.deleteAfter && auth.device === 'web') {
    const [session] = await tx
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, auth.sessionId), eq(sessions.userId, auth.userId)))
      .for('share');
    if (session?.device === 'web' && !session.revokedAt && session.expiresAt > clock.now()) return;
  }
  throw new AuthError('unauthorized', '需要有效的网页会话', 401);
}

async function batch(tx: Transaction, userId: string, batchId: string) {
  const [row] = await tx
    .select()
    .from(importBatches)
    .where(and(eq(importBatches.userId, userId), eq(importBatches.batchId, batchId)));
  return row;
}

async function getFundRules(input: ImportEnvelope, funds: FundService) {
  const codeByPosition = new Map(
    input.records.positions.flatMap((row) =>
      'fundCode' in row ? [[row.externalId, row.fundCode] as const] : [],
    ),
  );
  const codes = new Set<string>();
  for (const row of input.records.trades) {
    if (
      !('status' in row) ||
      row.status !== 'pending' ||
      !row.applicationDate ||
      !row.submittedDate ||
      row.beforeCutoff === undefined ||
      !row.settlementDate ||
      (row.kind !== 'buy' && row.kind !== 'sell')
    )
      continue;
    const code = codeByPosition.get(row.positionExternalId);
    if (code) codes.add(code);
  }
  for (const row of input.records.recurringPlans) {
    if ('active' in row && row.active && row.channelExternalId) codes.add(row.fundCode);
  }
  const requirements: FundRules = new Map();
  const queue = [...codes];
  for (let index = 0; index < queue.length; index += 6) {
    const results = await Promise.all(
      queue.slice(index, index + 6).map(async (code) => {
        try {
          const fund = await funds.get(code);
          return [code, fund?.code === code ? fund.settlement : null] as const;
        } catch (error) {
          if (!(error instanceof UpstreamError)) throw error;
          return [code, null] as const;
        }
      }),
    );
    for (const [code, rule] of results) requirements.set(code, rule);
  }
  return requirements;
}

async function planImport(
  tx: Transaction,
  deps: Pick<ImportDeps, 'calendar'>,
  userId: string,
  input: ImportEnvelope,
  now: Date,
  fundRules: FundRules,
) {
  const today = shanghaiDate(now);
  const { records, batchId, sourceId } = input;
  const report: ImportReport = {
    version: 1,
    batchId,
    sourceId,
    digest: '',
    status: 'previewed',
    accepted: [],
    conflicts: [],
    unsupported: [],
    committedAt: null,
  };
  const effects: Effect[] = [];
  const channelReferences = [...records.positions, ...records.recurringPlans].flatMap((row) =>
    'channelExternalId' in row && row.channelExternalId ? [row.channelExternalId] : [],
  );
  const allIds = [
    ...new Set([
      ...importKinds.flatMap((kind) => records[kind].map((row) => row.externalId)),
      ...channelReferences,
    ]),
  ];
  const mappings =
    allIds.length === 0
      ? []
      : await tx
          .select()
          .from(importRecords)
          .where(
            and(
              eq(importRecords.userId, userId),
              eq(importRecords.sourceId, sourceId),
              inArray(importRecords.externalId, allIds),
            ),
          );
  const mappingKey = ({ kind, externalId }: Identity) => `${kind}:${externalId}`;
  const mapped = new Map(mappings.map((row) => [mappingKey(row), row]));
  const channelRefs = new Map<string, string>();
  type PositionRef = {
    id: string;
    fundCode: string;
    shares: string;
    snapshotDate: string;
    created: boolean;
    hasRealizedBasis: boolean;
    matchesSnapshot: boolean;
  };
  const positionRefs = new Map<string, PositionRef>();
  const repeatedChannelNames = duplicateKeys(
    records.channels.flatMap((row) => ('name' in row && !row.existingChannelId ? [row.name] : [])),
  );
  const repeatedWatchAssets = duplicateKeys(
    records.watchlist.flatMap((row) => ('code' in row ? [`${row.kind}:${row.code}`] : [])),
  );
  const reservations = new Map<string, bigint>();
  const confirmedReductions = new Set(
    records.trades.flatMap((row) =>
      'status' in row &&
      row.status === 'confirmed' &&
      (row.kind === 'sell' || row.kind === 'transferOut')
        ? [row.positionExternalId]
        : [],
    ),
  );
  const [lastChannel] = await tx
    .select({ order: max(channels.sortOrder) })
    .from(channels)
    .where(eq(channels.userId, userId));
  let sortOrder = (lastChannel?.order ?? -1) + 1;

  function issue(
    identity: Identity,
    scope: 'conflicts' | 'unsupported',
    code: string,
    reason: string,
    targetId?: string,
  ) {
    const item: Problem = { ...identity, code, reason };
    if (targetId) item.targetId = targetId;
    report[scope].push(item);
  }

  function admit(identity: Identity, record: object, targetId: string, effect?: Effect) {
    const action = effect ? 'create' : 'link';
    report.accepted.push(effect ? { ...identity, action } : { ...identity, action, targetId });
    const acceptedIndex = report.accepted.length - 1;
    effects.push(async () => {
      await effect?.();
      await tx.insert(importRecords).values({
        userId,
        sourceId,
        ...identity,
        targetId,
        contentHash: hash(record),
      });
      report.accepted[acceptedIndex]!.targetId = targetId;
    });
  }

  async function existingChannel(id: string) {
    const [row] = await tx
      .select()
      .from(channels)
      .where(and(eq(channels.userId, userId), eq(channels.id, id)));
    return row;
  }

  async function existingPosition(id: string) {
    const [row] = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.userId, userId), eq(positions.id, id)));
    return row;
  }

  async function each<K extends ImportKind>(
    kind: K,
    process: (record: CompleteRecord<K>, identity: Identity) => Promise<void>,
  ) {
    const duplicates = duplicateKeys(records[kind].map((row) => row.externalId));
    for (const row of records[kind]) {
      const identity: Identity = { kind, externalId: row.externalId };
      if (duplicates.has(row.externalId)) {
        issue(identity, 'conflicts', 'duplicate_external_id', '同类记录的来源 ID 重复');
        continue;
      }
      if ('unsupportedReason' in row) {
        issue(identity, 'unsupported', 'source_unsupported', row.unsupportedReason);
        continue;
      }
      const previous = mapped.get(mappingKey(identity));
      if (!previous) {
        await process(row as CompleteRecord<K>, identity);
        continue;
      }
      if (hash(row) !== previous.contentHash) {
        issue(identity, 'conflicts', 'source_record_changed', '此来源记录已导入，内容后来发生变化');
        continue;
      }
      report.accepted.push({ ...identity, action: 'alreadyImported', targetId: previous.targetId });
      if (kind === 'channels' && (await existingChannel(previous.targetId))) {
        channelRefs.set(row.externalId, previous.targetId);
      }
      if (kind === 'positions' && 'fundCode' in row && 'snapshotDate' in row) {
        const target = await existingPosition(previous.targetId);
        if (target)
          positionRefs.set(row.externalId, {
            id: target.id,
            fundCode: target.fundCode,
            shares: target.shares,
            snapshotDate: target.snapshotDate,
            created: false,
            hasRealizedBasis: row.realizedGain !== undefined,
            matchesSnapshot:
              target.fundCode === row.fundCode &&
              target.snapshotDate === row.snapshotDate &&
              target.shares === fixed(row.shares, 4) &&
              target.totalCost === fixed(row.totalCost, 2) &&
              target.realizedGain === fixed(row.realizedGain ?? '0', 2) &&
              target.realizedGainCost === fixed(row.realizedGainCost ?? '0', 2),
          });
      }
    }
  }

  async function resolveChannel(externalId: string) {
    const planned = channelRefs.get(externalId);
    if (planned) return planned;
    // If a batch includes a disputed channel row, dependents must wait for its resolution.
    if (records.channels.some((row) => row.externalId === externalId)) return;
    const mappedId = mapped.get(mappingKey({ kind: 'channels', externalId }))?.targetId;
    if (mappedId && (await existingChannel(mappedId))) return mappedId;
  }

  await each('channels', async (row, identity) => {
    const [sameName] = await tx
      .select({ id: channels.id })
      .from(channels)
      .where(and(eq(channels.userId, userId), eq(channels.name, row.name)));
    if (row.existingChannelId) {
      const target = await existingChannel(row.existingChannelId);
      if (!target) {
        return issue(
          identity,
          'conflicts',
          'channel_target_unavailable',
          '请选择当前用户拥有的渠道',
        );
      }
      channelRefs.set(row.externalId, target.id);
      admit(identity, row, target.id);
      return;
    }
    if (sameName || repeatedChannelNames.has(row.name)) {
      return issue(
        identity,
        'conflicts',
        'channel_name_exists',
        '已有同名渠道，请明确选择目标渠道',
        sameName?.id,
      );
    }
    const id = randomUUID();
    const values = { id, userId, name: row.name, sortOrder: sortOrder++ };
    channelRefs.set(row.externalId, id);
    admit(identity, row, id, async () => {
      await tx.insert(channels).values(values);
    });
  });

  const incomingPositionKeys: string[] = [];
  for (const row of records.positions) {
    if (!('channelExternalId' in row)) continue;
    const channelId = await resolveChannel(row.channelExternalId);
    if (channelId) incomingPositionKeys.push(`${channelId}:${row.fundCode}`);
  }
  const repeatedPositionKeys = duplicateKeys(incomingPositionKeys);
  await each('positions', async (row, identity) => {
    const channelId = await resolveChannel(row.channelExternalId);
    if (!channelId) {
      return issue(identity, 'conflicts', 'channel_unresolved', '请先导入或关联此持仓的来源渠道');
    }
    const key = `${channelId}:${row.fundCode}`;
    const [existing] = await tx
      .select({ id: positions.id })
      .from(positions)
      .where(
        and(
          eq(positions.userId, userId),
          eq(positions.channelId, channelId),
          eq(positions.fundCode, row.fundCode),
        ),
      );
    if (existing || repeatedPositionKeys.has(key)) {
      return issue(
        identity,
        'conflicts',
        'position_exists',
        '此渠道已有同基金持仓，请先核对两份快照',
        existing?.id,
      );
    }
    if (row.snapshotDate > today || (Number(row.shares) === 0 && Number(row.totalCost) !== 0)) {
      return issue(identity, 'conflicts', 'invalid_snapshot', '请核对快照日期、份额与成本');
    }
    if (
      (row.realizedGain === undefined) !== (row.realizedGainCost === undefined) ||
      (row.realizedGain === undefined && confirmedReductions.has(row.externalId))
    ) {
      return issue(
        identity,
        'conflicts',
        'realized_totals_incomplete',
        '请同时核实已实现收益和对应成本',
      );
    }
    const id = randomUUID();
    const shares = fixed(row.shares, 4);
    const values = {
      id,
      userId,
      channelId,
      fundCode: row.fundCode,
      shares,
      totalCost: fixed(row.totalCost, 2),
      snapshotDate: row.snapshotDate,
      realizedGain: fixed(row.realizedGain ?? '0', 2),
      realizedGainCost: fixed(row.realizedGainCost ?? '0', 2),
    };
    positionRefs.set(row.externalId, {
      id,
      fundCode: row.fundCode,
      shares,
      snapshotDate: row.snapshotDate,
      created: true,
      hasRealizedBasis: row.realizedGain !== undefined,
      matchesSnapshot: true,
    });
    admit(identity, row, id, async () => {
      const [created] = await tx.insert(positions).values(values).returning();
      await linkPendingSwitchIns(tx, created!);
    });
  });

  await each('trades', async (row, identity) => {
    if (row.kind !== 'buy' && row.kind !== 'sell') {
      return issue(
        identity,
        'unsupported',
        'switch_history_unsupported',
        '调仓需要可核实的配对历史',
      );
    }
    const { submittedDate, beforeCutoff, applicationDate, settlementDate, feeRate } = row;
    const confirmed = row.status === 'confirmed';
    const quantity = fixedFromDb(
      (row.kind === 'buy' ? row.amount : row.shares) ?? '0',
      row.kind === 'buy' ? 2 : 4,
    );
    if (
      !submittedDate ||
      beforeCutoff === undefined ||
      !applicationDate ||
      !settlementDate ||
      feeRate === undefined ||
      quantity.value <= 0n ||
      (confirmed &&
        (!row.includedInSnapshot ||
          !row.confirmedNav ||
          !row.confirmedShares ||
          (row.kind === 'sell' && row.amount === undefined)))
    ) {
      return issue(
        identity,
        'unsupported',
        confirmed ? 'trade_history_incomplete' : 'trade_terms_incomplete',
        confirmed
          ? '缺少实际成交事实或该交易已包含在快照中的确认'
          : '缺少在途交易的日期、数量或费率',
      );
    }
    const position = positionRefs.get(row.positionExternalId);
    if (!position) {
      return issue(identity, 'conflicts', 'position_unresolved', '请在本批次提供此交易的来源持仓');
    }
    if (
      submittedDate > today ||
      submittedDate > applicationDate ||
      applicationDate > settlementDate ||
      (!beforeCutoff && submittedDate === applicationDate)
    ) {
      return issue(
        identity,
        'conflicts',
        'trade_date_conflict',
        '交易提交日、申请日与确认日不一致',
      );
    }

    if (!position.created && !position.matchesSnapshot) {
      return issue(
        identity,
        'conflicts',
        'position_snapshot_changed',
        '持仓快照在导入后已发生变化，请核对交易归属',
      );
    }
    if (!position.created) {
      const [similar] = await tx
        .select({ id: trades.id })
        .from(trades)
        .where(
          and(
            eq(trades.positionId, position.id),
            eq(trades.type, row.kind),
            eq(trades.submittedDate, submittedDate),
            eq(trades.beforeCutoff, beforeCutoff),
            eq(trades.applicationDate, applicationDate),
            eq(trades.settlementDate, settlementDate),
            eq(trades.feeRate, fixed(feeRate, 6)),
            row.kind === 'buy'
              ? eq(trades.amount, formatFixed(quantity))
              : eq(trades.shares, formatFixed(quantity)),
          ),
        )
        .limit(1);
      if (similar) {
        return issue(
          identity,
          'conflicts',
          'trade_already_present',
          '此持仓有相同交易，请确认是否重复',
          similar.id,
        );
      }
    }

    if (confirmed) {
      if (
        settlementDate > position.snapshotDate ||
        (row.kind === 'sell' && !position.hasRealizedBasis)
      ) {
        return issue(
          identity,
          'conflicts',
          'history_snapshot_mismatch',
          '请核对持仓快照是否已包含这笔交易和对应收益',
        );
      }
      const nav = fixedFromDb(row.confirmedNav!, 4);
      const confirmedShares = fixedFromDb(row.confirmedShares!, 4);
      const denominator = { value: 1_000_000n + fixedFromDb(feeRate, 6).value, scale: 6 };
      const expectedShares =
        nav.value > 0n && row.kind === 'buy'
          ? divide(divide(quantity, denominator, 18), nav, 4).value
          : quantity.value;
      const fee = fixedFromDb(feeRate, 6);
      // Studio rounds gross proceeds before applying fees. Core rounds only net proceeds.
      const netRate = { value: 1_000_000n - fee.value, scale: 6 };
      const coreProceeds = multiply(multiply(quantity, nav, 8), netRate, 2).value;
      const studioProceeds = multiply(multiply(quantity, nav, 2), netRate, 2).value;
      const recordedProceeds = row.kind === 'sell' ? fixedFromDb(row.amount!, 2).value : null;
      if (
        nav.value <= 0n ||
        confirmedShares.value <= 0n ||
        expectedShares !== confirmedShares.value ||
        (recordedProceeds !== null &&
          recordedProceeds !== coreProceeds &&
          recordedProceeds !== studioProceeds) ||
        (row.kind === 'buy' &&
          row.shares !== undefined &&
          fixedFromDb(row.shares, 4).value !== confirmedShares.value)
      ) {
        return issue(
          identity,
          'conflicts',
          'trade_execution_conflict',
          '成交净值、确认份额、费率或到账金额不能对平',
        );
      }
    } else {
      if (
        row.confirmedNav !== undefined ||
        row.confirmedShares !== undefined ||
        row.includedInSnapshot ||
        (row.kind === 'buy' ? row.shares !== undefined : row.amount !== undefined)
      ) {
        return issue(identity, 'conflicts', 'trade_state_conflict', '在途交易包含已确认字段');
      }
      const rule = fundRules.get(position.fundCode);
      const dates =
        rule?.source === 'upstream'
          ? recomputeDates(submittedDate, beforeCutoff, rule.tPlusN, deps.calendar)
          : null;
      if (!dates) {
        return issue(
          identity,
          'unsupported',
          'trade_calendar_unavailable',
          '基金确认规则或交易日历未经核实',
        );
      }
      if (dates.applicationDate !== applicationDate || dates.settlementDate !== settlementDate) {
        return issue(
          identity,
          'conflicts',
          'trade_calendar_mismatch',
          '来源日期与 Core 确认规则不一致',
        );
      }
      if (!position.created) {
        const [sameDay] = await tx
          .select({ id: trades.id })
          .from(trades)
          .where(
            and(
              eq(trades.positionId, position.id),
              eq(trades.status, 'pending'),
              eq(trades.applicationDate, applicationDate),
            ),
          )
          .limit(1);
        if (sameDay) {
          return issue(
            identity,
            'conflicts',
            'trade_order_unresolved',
            '同日已有其他在途交易，无法确认结算顺序',
          );
        }
      }
      if (row.kind === 'sell') {
        let reserved = reservations.get(position.id);
        if (reserved === undefined) {
          const [existing] = await tx
            .select({ quantity: sql<string>`coalesce(sum(${trades.shares}), 0)::text` })
            .from(trades)
            .where(
              and(
                eq(trades.positionId, position.id),
                eq(trades.status, 'pending'),
                inArray(trades.type, ['sell', 'switch_out']),
              ),
            );
          reserved = fixedFromDb(existing!.quantity, 4).value;
        }
        if (reserved + quantity.value > fixedFromDb(position.shares, 4).value) {
          return issue(
            identity,
            'conflicts',
            'insufficient_shares',
            '扣除其他在途交易后，可卖份额不足',
          );
        }
        reservations.set(position.id, reserved + quantity.value);
      }
    }

    const id = randomUUID();
    const values = {
      id,
      positionId: position.id,
      type: row.kind,
      status: row.status,
      submittedDate,
      beforeCutoff,
      applicationDate,
      settlementDate,
      feeRate: fixed(feeRate, 6),
      amount: row.amount === undefined ? null : fixed(row.amount, 2),
      shares: row.kind === 'sell' ? formatFixed(quantity) : null,
      confirmedNav: confirmed ? fixed(row.confirmedNav!, 4) : null,
      confirmedShares: confirmed ? fixed(row.confirmedShares!, 4) : null,
      source: 'legacy',
      // Core uses creation order to break same-day settlement ties.
      createdAt: new Date(now.getTime() + records.trades.indexOf(row)),
    };
    admit(identity, row, id, async () => {
      await tx.insert(trades).values(values);
    });
  });

  await each('watchlist', async (row, identity) => {
    if (!WatchlistAssetSchema.safeParse({ kind: row.kind, code: row.code }).success)
      return issue(identity, 'unsupported', 'watch_asset_unsupported', 'Core 尚不支持该自选代码');
    if (row.platform) {
      return issue(
        identity,
        'conflicts',
        'watch_platform_unresolved',
        '请确认此渠道自选是否可迁移为用户自选',
      );
    }
    const at = row.anchorDate ?? row.anchorAt ?? null;
    const decimals = row.kind === 'fund' ? 4 : 2;
    const price =
      row.anchorPrice === undefined
        ? null
        : parseFixed(row.anchorPrice.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, ''), decimals);
    if (
      (row.anchorDate && row.anchorAt) ||
      Boolean(at) !== (row.anchorPrice !== undefined) ||
      (row.anchorPrice !== undefined && (!price || price.value <= 0n)) ||
      (row.anchorDate && row.anchorDate > today) ||
      (row.anchorAt && Date.parse(row.anchorAt) > now.getTime())
    ) {
      return issue(
        identity,
        'conflicts',
        'watch_anchor_invalid',
        '锚点需要准确的价格和来源日期或时间，精度须符合资产类型',
      );
    }
    const targetId = `${row.kind}:${row.code}`;
    const anchorPrice = price ? formatFixed(price) : null;
    const [existing] = await tx
      .select()
      .from(watchlistItems)
      .where(and(eq(watchlistItems.userId, userId), eq(watchlistItems.fundCode, row.code)));
    if (existing) {
      const current = existing.anchorPrice === null ? null : fixed(existing.anchorPrice, decimals);
      if (existing.kind !== row.kind || existing.anchorAt !== at || current !== anchorPrice) {
        return issue(
          identity,
          'conflicts',
          'watch_anchor_conflict',
          '自选项已存在且锚点不同，请核对后处理',
          targetId,
        );
      }
      admit(identity, row, targetId);
      return;
    }
    if (repeatedWatchAssets.has(targetId)) {
      return issue(identity, 'conflicts', 'duplicate_watch_asset', '批次内已有相同自选项');
    }
    admit(identity, row, targetId, async () => {
      await tx.insert(watchlistItems).values({
        userId,
        kind: row.kind,
        fundCode: row.code,
        anchorPrice,
        anchorAt: at,
      });
    });
  });

  const planIdentity = (channelId: string, row: CompleteRecord<'recurringPlans'>) =>
    JSON.stringify([
      channelId,
      row.fundCode,
      fixed(row.amount, 2),
      row.frequency,
      row.frequencyDay ?? null,
    ]);
  const incomingPlanKeys: string[] = [];
  for (const row of records.recurringPlans) {
    if (!('channelExternalId' in row) || !row.channelExternalId) continue;
    const channelId = await resolveChannel(row.channelExternalId);
    if (channelId) incomingPlanKeys.push(planIdentity(channelId, row));
  }
  const repeatedPlanKeys = duplicateKeys(incomingPlanKeys);
  await each('recurringPlans', async (row, identity) => {
    const channelId = row.channelExternalId && (await resolveChannel(row.channelExternalId));
    if (!channelId)
      return issue(identity, 'conflicts', 'plan_channel_unresolved', '请选择定投渠道');
    const frequencyDay = row.frequencyDay ?? null;
    const amount = fixed(row.amount, 2);
    if (
      !validFrequencyDay(row.frequency, frequencyDay) ||
      Number(amount) <= 0 ||
      row.amount.split('.')[0]!.length > 16
    ) {
      return issue(identity, 'conflicts', 'plan_terms_invalid', '请核对正数定投金额与计划频率');
    }
    const cursorDate = row.active
      ? nominalDate(row.startDate, { frequency: row.frequency, frequencyDay })
      : null;
    if (row.active && (row.startDate <= today || !cursorDate)) {
      return issue(
        identity,
        'conflicts',
        'plan_start_conflict',
        '启用导入的计划需设置将来的开始日期',
      );
    }
    if (row.active && !fundRules.get(row.fundCode)) {
      return issue(identity, 'unsupported', 'plan_fund_unavailable', '启用前需核实定投基金');
    }
    const key = planIdentity(channelId, row);
    const existing = await tx
      .select()
      .from(recurringPlans)
      .where(
        and(
          eq(recurringPlans.userId, userId),
          eq(recurringPlans.channelId, channelId),
          eq(recurringPlans.fundCode, row.fundCode),
          eq(recurringPlans.amount, amount),
          eq(recurringPlans.frequency, row.frequency),
          frequencyDay === null
            ? sql`${recurringPlans.frequencyDay} is null`
            : eq(recurringPlans.frequencyDay, frequencyDay),
        ),
      )
      .limit(1);
    if (existing.length || repeatedPlanKeys.has(key)) {
      return issue(
        identity,
        'conflicts',
        'plan_exists',
        '已存在相同基金、渠道、金额与频率的定投计划',
        existing[0]?.id,
      );
    }
    const id = randomUUID();
    admit(identity, row, id, async () => {
      await tx.insert(recurringPlans).values({
        id,
        userId,
        channelId,
        fundCode: row.fundCode,
        amount,
        frequency: row.frequency,
        frequencyDay,
        active: row.active,
        startDate: row.startDate,
        feeRate: fixed(row.feeRate, 6),
        cursorDate,
      });
    });
  });

  return { report, effects };
}

export function createImportService(deps: ImportDeps) {
  async function process(auth: SessionInfo, input: ImportEnvelope, digest?: string) {
    const contentHash = hash(input);
    function verify(existing: Awaited<ReturnType<typeof batch>>) {
      if (existing && existing.contentHash !== contentHash) conflict('此批次 ID 已用于其他内容');
      if (digest !== undefined && (!existing || existing.report.digest !== digest)) {
        conflict('提交内容与预览不匹配，请重新预览');
      }
      return existing?.report.status === 'committed' ? existing.report : null;
    }
    // Check ownership and retry state before any metadata lookups, then recheck under the write lock.
    const completed = await deps.db.transaction(async (tx) => {
      await lockOwner(tx, auth, deps.clock);
      return verify(await batch(tx, auth.userId, input.batchId));
    });
    if (completed) return completed;
    const fundRules = await getFundRules(input, deps.funds);

    return deps.db.transaction(async (tx) => {
      await lockOwner(tx, auth, deps.clock);
      const now = deps.clock.now();
      const existing = await batch(tx, auth.userId, input.batchId);
      const replay = verify(existing);
      if (replay) return replay;
      const { report, effects } = await planImport(tx, deps, auth.userId, input, now, fundRules);
      report.digest = hash([auth.userId, contentHash, report]);
      if (digest !== undefined) {
        if (report.digest !== digest) conflict('预览条件已经变化，请重新预览并确认');
        for (const effect of effects) await effect();
        report.status = 'committed';
        report.committedAt = now.toISOString();
      }
      await tx
        .insert(importBatches)
        .values({
          userId: auth.userId,
          batchId: input.batchId,
          contentHash,
          report,
        })
        .onConflictDoUpdate({
          target: [importBatches.userId, importBatches.batchId],
          set: { report },
        });
      return report;
    });
  }

  return {
    preview: (auth: SessionInfo, input: ImportEnvelope) => process(auth, input),
    commit: (auth: SessionInfo, input: ImportEnvelope, digest: string) =>
      process(auth, input, digest),
    report(auth: SessionInfo, batchId: string) {
      return deps.db.transaction(async (tx) => {
        await lockOwner(tx, auth, deps.clock);
        const existing = await batch(tx, auth.userId, batchId);
        if (!existing) throw new PositionError('not_found', '导入批次不存在', 404);
        return existing.report;
      });
    },
  };
}

export type ImportService = ReturnType<typeof createImportService>;
