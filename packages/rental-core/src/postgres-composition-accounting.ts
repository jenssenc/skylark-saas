/** 固定组合的金额只来自原成员期间。逐笔核对半开区间、逐段历史数量与整份份额，跨版本的月额不按天数或件数重摊。
 * 同一 RepeatableRead 事务内沿 operatingBasis 一次批量加载必要成员原来源，建请求内原订单索引，
 * 复用 projectStatement(serviceGaps) 与 operatingBasis.changedAfter(cutoffAt)，
 * 内存投影各营业月、跨版本补录、三口径投入回本（整套回本严格只用可证归属本组合的资金事件）、
 * 逐笔归属核对、实际同单/独立出租分析、真实历史事件履历与支持当前筛选的同版受权导出。 */
import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RequestIdentity } from "@rental-os/platform-server/request-identity";
import type { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetAccounting } from "./asset-accounting";
import type {
  AssetPayback,
  AssetPeriodCost,
  AssetPeriodEntry,
  AssetPeriodMetric,
  AssetPeriodTarget,
  AssetPeriodView,
} from "./asset-accounting-period";
import { periodAuthority, type RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import { operatingEntries, paymentOf, projectStatement } from "./asset-accounting-statement";
import { accountingGapCodes } from "./asset-accounting-gaps";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { assetMonth, paymentEntries, periodTotals } from "./asset-accounting-ledger";
import { addAccountingMonths, assetPayback, periodInstant } from "./asset-depreciation";
import { businessDateKey, businessDateKeyFromIndex, businessDayIndex, businessInstantAt, isValidTimeZone } from "./business-day";
import type { FixedComposition, FixedCompositionEvent } from "./fixed-compositions";
import { sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";
import type { AssetUtilizationWindow } from "./asset-utilization";
import type { AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import { buildCompositionFulfillment, paybackSnapshotAtFirstCovered, type CompositionHandoverLoadStatus } from "./composition-fulfillment";
import {
  buildCompositionTrendFulfillment,
  hasHandoverChangedAfter,
  type TrendMonthSliceInput,
} from "./composition-trend-fulfillment";
import {
  aggregateTrendGroupsByCurrencyTax,
  assertExportFilterSectionAlignment,
  buildStableAccountingPreviewToken,
  filterMembersByGap,
  filterTrendMonthsByAnomaly,
  projectFilteredFulfillment,
  stableHandoverFingerprint,
  summarizeFilteredTrendFulfillment,
  summarizeFilteredTrendUnassignedAndGaps,
} from "./composition-export";
import type {
  compositionAccountingExportQuery,
  compositionAccountingQuery,
  compositionAccountingTrendExportQuery,
  compositionAccountingTrendQuery,
  CompositionAccountingEntry,
  CompositionAccountingExport,
  CompositionAccountingExportFilters,
  CompositionAccountingGap,
  CompositionAccountingGroup,
  CompositionAccountingMember,
  CompositionAccountingTrendExport,
  CompositionAccountingTrendView,
  CompositionAccountingView,
  CompositionAttributionRow,
  CompositionCapitalPaymentStatus,
  CompositionCashTimingRelation,
  CompositionExitedMemberSummary,
  CompositionExpenseBreakdown,
  CompositionGapAdjustment,
  CompositionInvestmentCoverageKey,
  CompositionInvestmentGroup,
  CompositionInvestmentSummary,
  CompositionInvestmentTaxBasisRow,
  CompositionMemberChange,
  CompositionMemberChangeKind,
  CompositionMemberInvestment,
  CompositionMetricCoverage,
  CompositionMonthVersion,
  CompositionOperatingEvent,
  CompositionRevisionOperatingSummary,
  CompositionSnapshotMode,
  CompositionTaxBasis,
  CompositionTrendActivityStatus,
  CompositionTrendAnomaly,
  CompositionTrendClosedStatus,
  CompositionTrendMonth,
  CompositionTrendVersionSlice,
  CompositionUnassignedGroup,
  CompositionVersionEnding,
  CompositionVersionTransitionSummary,
  CompositionWindowCoverageKey,
  CompositionWindowSummary,
} from "./composition-accounting";
import {
  COMPOSITION_INVESTMENT_COVERAGE_KEYS,
  COMPOSITION_WINDOW_COVERAGE_KEYS,
} from "./composition-accounting";

export type CompositionMemberBasis =
  Awaited<ReturnType<RentalAssetAccountingRepository<RentalCoreFactTransaction>["operatingBasis"]>> extends Map<string, infer B>
    ? B
    : never;

export type CompositionBatchBasis = {
  /** 键为 `${kind}:${id}`；值为 null 表示单件经营档案尚未明确币种（已通过原权限与档案核验）。 */
  basisByKey: Map<string, CompositionMemberBasis | null>;
  /** 本次批读捕获的全部去重原订单经营投影，键为 orderId。 */
  orders: Map<string, AssetAccounting>;
  /** 本次按需批读捕获的 DEV-2 原始出租交接凭据，键为 `${kind}:${id}`。 */
  handoversByKey: Map<string, AccountingRentalHandovers>;
  /** 原始出租交接读取状态（已加载、未请求、缺少权限、超限或未来期间）。 */
  handoverStatus: CompositionHandoverLoadStatus;
};

export type CompositionBasisLoader = (
  targets: readonly AssetPeriodTarget[],
  cutoffAt: string,
  handoverWindow?: AssetUtilizationWindow,
) => Promise<CompositionBatchBasis>;

export type CompositionExportOptions = {
  exporting?: boolean;
  previewToken?: string;
  previewObservedAt?: string;
  onVerifiedAt?: (verifiedAt: string) => void;
  filteredAnomaly?: CompositionTrendAnomaly;
  onFilteredTrendFulfillment?: (summary: CompositionAccountingTrendView["fulfillmentSummary"]) => void;
};

type Query = z.output<typeof compositionAccountingQuery>;
type ExportQuery = z.output<typeof compositionAccountingExportQuery>;
type TrendQuery = z.output<typeof compositionAccountingTrendQuery>;
type TrendExportQuery = z.output<typeof compositionAccountingTrendExportQuery>;
type Interval = { start: number; end: number };
type RentIntervalFact = Interval & { weightMillis: number; amount: number; otherTargets: boolean };
type RentIntervals = Map<string, RentIntervalFact>;
type Period = Pick<AssetPeriodView, "timeZone" | "startAt" | "endAt" | "observedAt">;
type ProjectedMemberPeriod = {
  view: AssetPeriodView;
  adjustmentPending: boolean;
  serviceGaps: readonly string[];
};
type UnassignedRecord = {
  memberKind: "asset" | "lot";
  memberId: string;
  currency: string | null;
  entry: CompositionAccountingEntry;
  reason: CompositionAccountingGap;
};
type MemberSubSegment = Interval & { revision: number };
type MemberSegment = Interval & {
  quantity: number;
  sourceQuantity: number;
  sourceRevision: number;
  fullAtSegment: boolean;
  revision: number;
  revisions: number[];
  subSegments: MemberSubSegment[];
};

const invalid = () => new ServiceUnavailableException("固定组合与原资产期间的对象、时间或明细依据不一致");

const CHANGE_ORDER: Record<CompositionMemberChangeKind, number> = {
  added: 0,
  removed: 1,
  quantity_changed: 2,
  retained: 3,
};

const UNASSIGNED_REASON_PRIORITY: Record<CompositionAccountingGap, number> = {
  source_conflict: 0,
  source_changed: 1,
  membership_unverified: 2,
  partial_quantity: 3,
  crosses_revision: 4,
  service_interval_unverified: 5,
  currency_missing: 6,
  not_closed: 7,
  adjustment_pending: 8,
  outside_interval: 9,
  no_entries: 10,
};

const NON_HISTORY_GAP_CODES = new Set(["no_entries", "outside_interval", "not_closed", "adjustment_pending"]);

const memberKey = (kind: "asset" | "lot", id: string) => `${kind}:${id}`;

const entryFactKey = (kind: "asset" | "lot", id: string, entry: AssetPeriodEntry) =>
  JSON.stringify([
    kind,
    id,
    entry.source,
    entry.sourceId,
    entry.key,
    entry.revision,
    entry.metric,
    entry.month,
    entry.occurredAt,
    entry.recordedAt,
  ]);

function snapshotModeOf(basis: Query["basis"]): CompositionSnapshotMode {
  if (basis === "closed") return "frozen_closed_snapshot";
  if (basis === "adjusted") return "frozen_adjusted_snapshot";
  if (basis === "recorded") return "recomputed_recorded";
  return "recomputed_current";
}

/** 请求级原订单租金区间索引：单次遍历 orders 建索引，记录每条订单是否含其他资产目标及每条费用行完整月份集合，避免按成员×月份反复全量扫描。 */
class RentIntervalIndex {
  private readonly serviceByTargetMonth = new Map<string, RentIntervals>();
  private readonly recordedByTargetMonth = new Map<string, RentIntervals>();
  private readonly allByTarget = new Map<string, RentIntervals>();
  private readonly allSlicesByTargetLine = new Map<string, Array<{ month: string; start: number; end: number }>>();
  private readonly orderTargets = new Map<string, Set<string>>();
  private readonly empty: RentIntervals = new Map();

  constructor(orders: ReadonlyMap<string, AssetAccounting>) {
    for (const order of orders.values()) {
      const allOrderTargets = new Set<string>();
      for (const line of order.lines) {
        for (const asset of line.assets) allOrderTargets.add(asset.assetId);
      }
      this.orderTargets.set(order.orderId, allOrderTargets);

      for (const line of order.lines) {
        const key = line.reductionCode
          ? JSON.stringify(["reduction", line.reductionCode, line.quoteLine])
          : rentCashTargetKey(line);
        const start = Date.parse(line.feeStartAt);
        const end = Date.parse(line.feeEndAt);
        const hasPendingOther = order.pendingLines.length > 0;
        for (const asset of line.assets) {
          const targetKey = asset.assetId;
          const otherTargets = hasPendingOther || allOrderTargets.size > 1;
          const lineBucketKey = `${targetKey}\u0000${order.orderId}\u0000${key}`;
          const lineSlices = this.allSlicesByTargetLine.get(lineBucketKey) ?? [];
          for (const slice of asset.months) {
            const factId = JSON.stringify([order.orderId, key, line.recordedAt, slice.month]);
            const fact: RentIntervalFact = {
              start,
              end,
              weightMillis: slice.weightMillis,
              amount: slice.amount,
              otherTargets,
            };
            this.put(this.serviceByTargetMonth, `${targetKey}\u0000${slice.month}`, factId, fact);
            this.put(this.recordedByTargetMonth, `${targetKey}\u0000${line.recordedMonth}`, factId, fact);
            this.put(this.allByTarget, targetKey, factId, fact);
            lineSlices.push({ month: slice.month, start, end });
          }
          this.allSlicesByTargetLine.set(lineBucketKey, lineSlices);
        }
      }
    }
  }

  private put(bucketMap: Map<string, RentIntervals>, bucketKey: string, factId: string, fact: RentIntervalFact) {
    let bucket = bucketMap.get(bucketKey);
    if (!bucket) {
      bucket = new Map();
      bucketMap.set(bucketKey, bucket);
    }
    if (bucket.has(factId)) throw invalid();
    bucket.set(factId, fact);
  }

  forMemberMonth(kind: "asset" | "lot", id: string, month: string, basis: Query["basis"]): RentIntervals {
    const targetKey = kind === "lot" ? `lot:${id}` : id;
    const map = basis === "recorded" ? this.recordedByTargetMonth : this.serviceByTargetMonth;
    return map.get(`${targetKey}\u0000${month}`) ?? this.empty;
  }

  forMemberAll(kind: "asset" | "lot", id: string): RentIntervals {
    const targetKey = kind === "lot" ? `lot:${id}` : id;
    return this.allByTarget.get(targetKey) ?? this.empty;
  }

  /** 返回同一原订单费用行在完整原始租期内的全部分期月份（不受历史截止截断），用于防止截断后把跨界行误判为整笔归属。 */
  fullLineSlices(kind: "asset" | "lot", id: string, orderId: string, lineKey: string): ReadonlyArray<{ month: string; start: number; end: number }> {
    const targetKey = kind === "lot" ? `lot:${id}` : id;
    return this.allSlicesByTargetLine.get(`${targetKey}\u0000${orderId}\u0000${lineKey}`) ?? [];
  }

  orderHasOtherTargets(orderId: string, compositionTargetKeys: ReadonlySet<string>): boolean {
    const targets = this.orderTargets.get(orderId);
    if (!targets) return false;
    for (const target of targets) {
      if (!compositionTargetKeys.has(target)) return true;
    }
    return false;
  }
}

function originalCost(entry: AssetPeriodEntry, costs: AssetPeriodCost[]) {
  if (entry.source !== "receipt" && entry.source !== "work_order") return undefined;
  const classification = entry.metric === "capital" || entry.metric === "capitalPaid" ? "capital" : "expense";
  return costs.find(cost => cost.kind === entry.source && cost.id === entry.sourceId
    && cost.classification === classification && String(cost.revision) === entry.revision);
}

function entryTaxBasis(entry: AssetPeriodEntry, cost: AssetPeriodCost | undefined, view: AssetPeriodView): CompositionTaxBasis {
  if (cost) return cost.taxBasis;
  if (entry.source === "disposal") {
    const handover = view.handovers.find(item => item.exitId === entry.sourceId);
    return handover?.saleTaxBasis ?? "unspecified";
  }
  return "unspecified";
}

function sumMetric(rows: ReadonlyArray<{ amount: number }>): number | null {
  return rows.length ? sumMoney(rows.map(row => row.amount)) : null;
}

function sumNumbers(values: readonly number[]): number | null {
  return values.length ? sumMoney([...values]) : null;
}

/** 将已归属日常费用、经营实付及正式租金核减拆解；总额保持与 amounts.expense/expensePaid/rent 同源一致。 */
function expenseBreakdownOf(entries: CompositionAccountingEntry[]): CompositionExpenseBreakdown {
  const expenses = entries.filter(row => row.metric === "expense");
  const paid = entries.filter(row => row.metric === "expensePaid");
  const reductions = entries.filter(row => row.metric === "rent" && row.key.startsWith('["reduction",'));
  return {
    maintenanceExpense: sumMetric(expenses.filter(row => row.source === "work_order")),
    otherExpense: sumMetric(expenses.filter(row => row.source !== "work_order")),
    maintenanceExpensePaid: sumMetric(paid.filter(row => row.source === "work_order")),
    otherExpensePaid: sumMetric(paid.filter(row => row.source !== "work_order")),
    rentReduction: sumMetric(reductions),
  };
}

function summarizeGroups(items: Array<{ currency: string; entry: CompositionAccountingEntry }>): CompositionAccountingGroup[] {
  const groups = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; entries: CompositionAccountingEntry[] }>();
  for (const { currency, entry } of items) {
    if (!currency) throw invalid();
    const key = JSON.stringify([currency, entry.taxBasis]);
    let group = groups.get(key);
    if (!group) {
      group = { currency, taxBasis: entry.taxBasis, entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }
  return Array.from(groups.values())
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis))
    .map(({ currency, taxBasis, entries }) => ({
      currency,
      taxBasis,
      amounts: periodTotals(entries, entries.some(row => row.metric === "depreciation")),
      expenseBreakdown: expenseBreakdownOf(entries),
    }));
}

/** 按 (reason, metric, currency, taxBasis) 汇总去重后的待归属原笔，绝不混合不同指标或跨币种求和。 */
function summarizeUnassigned(records: Iterable<UnassignedRecord>): CompositionUnassignedGroup[] {
  const buckets = new Map<string, {
    reason: CompositionAccountingGap;
    metric: AssetPeriodMetric;
    currency: string | null;
    taxBasis: CompositionTaxBasis;
    count: number;
    amounts: number[];
  }>();
  for (const record of records) {
    const key = JSON.stringify([record.reason, record.entry.metric, record.currency ?? "", record.entry.taxBasis]);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        reason: record.reason,
        metric: record.entry.metric,
        currency: record.currency,
        taxBasis: record.entry.taxBasis,
        count: 0,
        amounts: [],
      };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (record.currency !== null) bucket.amounts.push(record.entry.amount);
  }
  return Array.from(buckets.values())
    .sort((a, b) =>
      UNASSIGNED_REASON_PRIORITY[a.reason] - UNASSIGNED_REASON_PRIORITY[b.reason]
      || a.metric.localeCompare(b.metric)
      || (a.currency ?? "").localeCompare(b.currency ?? "")
      || a.taxBasis.localeCompare(b.taxBasis))
    .map(bucket => ({
      reason: bucket.reason,
      metric: bucket.metric,
      currency: bucket.currency,
      taxBasis: bucket.taxBasis,
      count: bucket.count,
      amount: bucket.currency !== null && bucket.amounts.length ? sumMoney(bucket.amounts) : null,
    }));
}

function recordUnassigned(target: Map<string, UnassignedRecord>, item: UnassignedRecord) {
  const key = entryFactKey(item.memberKind, item.memberId, item.entry);
  const existing = target.get(key);
  if (!existing || UNASSIGNED_REASON_PRIORITY[item.reason] < UNASSIGNED_REASON_PRIORITY[existing.reason]) {
    target.set(key, item);
  }
}

/** 真实成员结构签名：仅比较成员标识与入组数量，修改组合名称或备注不算发生换件。 */
function memberStructureSignature(version: FixedComposition): string {
  return version.members
    .map(m => `${m.source.kind}:${m.source.id}:${m.quantity}`)
    .sort()
    .join("|");
}

function hasTrueMemberStructureChanges(nonCloseEvents: ReadonlyArray<{ event: FixedCompositionEvent }>): boolean {
  if (nonCloseEvents.length <= 1) return false;
  const firstSig = memberStructureSignature(nonCloseEvents[0].event.after);
  return nonCloseEvents.some(({ event }) => memberStructureSignature(event.after) !== firstSig);
}

/** 对比相邻两个组合修订的冻结成员，清晰标出换入、换出、数量调整与延续。 */
function diffCompositionMembers(previous: FixedComposition | null, current: FixedComposition): CompositionMemberChange[] {
  const before = new Map((previous?.members ?? []).map(member => [memberKey(member.source.kind, member.source.id), member]));
  const after = new Map(current.members.map(member => [memberKey(member.source.kind, member.source.id), member]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  const changes: CompositionMemberChange[] = [];
  for (const key of keys) {
    const prev = before.get(key);
    const next = after.get(key);
    if (!prev && next) {
      changes.push({
        kind: next.source.kind,
        id: next.source.id,
        label: next.source.label,
        unit: next.source.unit,
        change: "added",
        previousQuantity: null,
        currentQuantity: next.quantity,
      });
    } else if (prev && !next) {
      changes.push({
        kind: prev.source.kind,
        id: prev.source.id,
        label: prev.source.label,
        unit: prev.source.unit,
        change: "removed",
        previousQuantity: prev.quantity,
        currentQuantity: null,
      });
    } else if (prev && next) {
      changes.push({
        kind: next.source.kind,
        id: next.source.id,
        label: next.source.label,
        unit: next.source.unit,
        change: prev.quantity === next.quantity ? "retained" : "quantity_changed",
        previousQuantity: prev.quantity,
        currentQuantity: next.quantity,
      });
    }
  }
  return changes.sort((a, b) =>
    CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change]
    || a.kind.localeCompare(b.kind)
    || a.id.localeCompare(b.id));
}

function versionEnding(history: FixedCompositionEvent[], revisionIndex: number): {
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
} {
  const next = history[revisionIndex + 1];
  if (!next) return { effectiveTo: null, endedBy: "active" };
  return {
    effectiveTo: next.after.recordedAt,
    endedBy: next.action === "close" ? "close" : "revise",
  };
}

/**
 * 若相邻修订仅修改组合名称或说明、成员集合与数量完全一致，则把同一成员的连续半开区间合并为归属核对区间，
 * 防止纯改名导致整月租金/费用/折旧无故变成 crosses_revision 待核；真实换件或数量变更边界始终硬隔离。
 */
function continuousMembershipSpan(
  history: FixedCompositionEvent[],
  revisionIndex: number,
  member: FixedComposition["members"][number],
): Interval {
  const current = history[revisionIndex].after;
  const sig = memberStructureSignature(current);
  let startIdx = revisionIndex;
  while (
    startIdx > 0
    && history[startIdx - 1].action !== "close"
    && memberStructureSignature(history[startIdx - 1].after) === sig
  ) {
    startIdx -= 1;
  }
  let endIdx = revisionIndex;
  while (
    endIdx + 1 < history.length
    && history[endIdx + 1].action !== "close"
    && memberStructureSignature(history[endIdx + 1].after) === sig
  ) {
    endIdx += 1;
  }
  const firstVer = history[startIdx].after;
  const { effectiveTo } = versionEnding(history, endIdx);
  return {
    start: Math.max(Date.parse(firstVer.effectiveFrom), Date.parse(member.source.effectiveFrom)),
    end: effectiveTo ? Date.parse(effectiveTo) : Infinity,
  };
}

function buildMonthVersions(
  history: FixedCompositionEvent[],
  period: Period,
  queriedRevision: number,
  retrospectiveRevisions: ReadonlySet<number>,
): CompositionMonthVersion[] {
  const periodStart = Date.parse(period.startAt);
  const periodEnd = Date.parse(period.endAt);
  const result: CompositionMonthVersion[] = [];
  for (let index = 0; index < history.length; index++) {
    const event = history[index];
    if (event.action === "close") continue;
    const version = event.after;
    const { effectiveTo, endedBy } = versionEnding(history, index);
    const start = Math.max(Date.parse(version.effectiveFrom), periodStart);
    const end = Math.min(effectiveTo ? Date.parse(effectiveTo) : Infinity, periodEnd);
    const monthOverlap = start < end
      ? { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() }
      : null;
    if (!monthOverlap && version.revision !== queriedRevision && !retrospectiveRevisions.has(version.revision)) continue;
    result.push({
      revision: version.revision,
      label: version.label,
      action: event.action,
      effectiveFrom: version.effectiveFrom,
      effectiveTo,
      endedBy,
      recordedAt: version.recordedAt,
      monthOverlap,
      memberCount: version.members.length,
      changes: diffCompositionMembers(event.before, version),
    });
  }
  return result;
}

/** 严格复用原期间服务期缺口 serviceGaps 核对关期调整，绝不将 recorded 口径的登记月缺口误判为服务期待调。 */
function computeGapAdjustment(
  projected: ProjectedMemberPeriod | null,
  fallbackObservedAt: string,
): CompositionGapAdjustment {
  if (!projected) {
    return {
      changeType: "none",
      canAdjust: false,
      baselineKind: null,
      baselineVersion: null,
      baselineObservedAt: null,
      currentObservedAt: fallbackObservedAt,
      baselineGaps: [],
      currentServiceGaps: ["currency_missing"],
      addedGaps: [],
      removedGaps: [],
      pendingAmountEntries: 0,
    };
  }
  const { view, serviceGaps } = projected;
  const previous = view.adjusted ?? view.closed;
  const currentServiceGaps = [...serviceGaps].sort();
  if (!previous) {
    return {
      changeType: "none",
      canAdjust: false,
      baselineKind: null,
      baselineVersion: null,
      baselineObservedAt: null,
      currentObservedAt: view.current.observedAt,
      baselineGaps: [],
      currentServiceGaps,
      addedGaps: [],
      removedGaps: [],
      pendingAmountEntries: 0,
    };
  }
  const baselineGaps = [...previous.gaps].sort();
  const baseSet = new Set(baselineGaps);
  const currSet = new Set(currentServiceGaps);
  const addedGaps = currentServiceGaps.filter(code => !baseSet.has(code));
  const removedGaps = baselineGaps.filter(code => !currSet.has(code));
  const hasAmountChange = view.pendingAdjustment.length > 0;
  const hasGapChange = addedGaps.length > 0 || removedGaps.length > 0;
  const changeType =
    hasAmountChange && hasGapChange ? "amount_and_gap"
      : hasAmountChange ? "amount_only"
        : hasGapChange ? "gap_only"
          : "none";
  return {
    changeType,
    canAdjust: view.allowedActions.includes("adjust"),
    baselineKind: view.adjusted ? "adjusted" : "closed",
    baselineVersion: previous.version,
    baselineObservedAt: previous.observedAt,
    currentObservedAt: view.current.observedAt,
    baselineGaps,
    currentServiceGaps,
    addedGaps,
    removedGaps,
    pendingAmountEntries: view.pendingAdjustment.length,
  };
}

/** 服务月金额的发生时间是分期起点。能证实整笔均在本版内才可计入，现金则只看原发生时刻。 */
function assignment(entry: AssetPeriodEntry, cost: AssetPeriodCost | undefined, membership: Interval,
  view: AssetPeriodView, basis: Query["basis"], rents: RentIntervals):
  "assigned" | "outside_interval" | "service_interval_unverified" | "crosses_revision" {
  const zone = view.timeZone;
  const at = Date.parse(entry.occurredAt);
  if (!Number.isFinite(at) || assetMonth(entry.occurredAt, zone) !== entry.month
    || assetMonth(entry.recordedAt, zone) !== entry.recordedMonth) throw invalid();
  if (membership.start >= membership.end || at >= membership.end) return "outside_interval";
  if (entry.metric !== "rent" && entry.metric !== "expense" && entry.metric !== "depreciation")
    return at < membership.start ? "outside_interval" : "assigned";

  const monthEnd = Date.parse(periodInstant(addAccountingMonths(entry.month, 1), zone));
  let end: number | undefined;
  if (entry.metric === "rent") {
    const rent = rents.get(JSON.stringify([entry.sourceId, entry.key, entry.revision, entry.month]));
    if (rent && rent.amount === entry.amount) {
      const start = Math.max(rent.start, Date.parse(periodInstant(entry.month, zone)));
      end = Math.min(rent.end, monthEnd);
      if (start !== at || !(rent.weightMillis > 0 && rent.weightMillis <= end - at)) return "service_interval_unverified";
      // 换机后单件可能只占完整费用行的几段。整行落在本版本内即可核定，跨版本不能拿时长反推片段起止。
      if (end > membership.start && (at < membership.start || end > membership.end) && rent.weightMillis < end - at)
        return "service_interval_unverified";
    }
  } else if (entry.metric === "expense" && cost) {
    const start = Math.max(Date.parse(cost.serviceFrom), Date.parse(periodInstant(entry.month, zone)));
    if (start !== at) return "service_interval_unverified";
    end = Math.min(Date.parse(cost.serviceTo), monthEnd);
  } else if (entry.metric === "depreciation" && (basis === "current" || basis === "recorded")) {
    // 仅实时口径有同一份逐月政策明细。已结版本不能用今天的折旧计划补出截止日。
    const slice = view.depreciation?.schedule.find(row => String(row.revision) === entry.revision
      && row.month === entry.month && row.expense === entry.amount);
    if (slice) {
      const stop = businessDateKeyFromIndex(businessDayIndex(entry.occurredAt, zone) + slice.days);
      end = businessInstantAt(stop, 0, zone);
    }
  }
  if (end !== undefined) {
    if (!Number.isFinite(end) || end < at || end > monthEnd) return "service_interval_unverified";
    if (end === at) return at < membership.start ? "outside_interval" : "assigned";
    if (end <= membership.start) return "outside_interval";
    return at >= membership.start && end <= membership.end ? "assigned" : "crosses_revision";
  }
  // 租金月片、折旧月片及旧成本快照可能只有起点。只有完整覆盖剩余服务月才可据此确定归属。
  if (monthEnd <= membership.start) return "outside_interval";
  return at >= membership.start && monthEnd <= membership.end ? "assigned" : "service_interval_unverified";
}

function memberPeriod(
  member: FixedComposition["members"][number],
  history: FixedCompositionEvent[],
  revisionIndex: number,
  effectiveTo: string | null,
  projected: ProjectedMemberPeriod | null,
  basisObj: CompositionMemberBasis | null,
  changedAfterCutoff: boolean,
  query: Pick<Query, "month" | "basis">,
  period: Period,
  rents: RentIntervals,
): CompositionAccountingMember {
  const version = history[revisionIndex].after;
  const { source, quantity } = member;
  // 纯改名连续修订合并归属区间，真实换件或数量变更仍严格按当版半开区间切分。
  const membership = continuousMembershipSpan(history, revisionIndex, member);
  const rawStart = Math.max(Date.parse(version.effectiveFrom), Date.parse(source.effectiveFrom));
  const rawEnd = effectiveTo ? Date.parse(effectiveTo) : Infinity;
  const start = Math.max(rawStart, Date.parse(period.startAt));
  const end = Math.min(rawEnd, Date.parse(period.endAt));
  const interval = start < end ? { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() } : null;
  const gapAdjustment = computeGapAdjustment(projected, period.observedAt);
  const view = projected?.view ?? null;

  if (!view) {
    return {
      source,
      quantity,
      interval,
      periodVersion: null,
      observedAt: null,
      changedAfterCutoff,
      closedSnapshotObservedAt: null,
      adjustedSnapshotObservedAt: null,
      gapAdjustment,
      memberExitedAt: null,
      lotRestructuredAt: null,
      groups: [],
      entries: [],
      unassigned: [],
      gaps: ["currency_missing"],
    };
  }
  if (view.target.kind !== source.kind || view.target.id !== source.id || view.month !== query.month) throw invalid();
  if (view.timeZone !== period.timeZone || view.startAt !== period.startAt || view.endAt !== period.endAt
    || businessDateKey(view.observedAt, view.timeZone) !== businessDateKey(period.observedAt, view.timeZone))
    throw new ConflictException("组合成员核算时区或营业日已变化，请重新读取");
  const snapshot = query.basis === "closed" ? view.closed : query.basis === "adjusted" ? view.adjusted ?? view.closed : view.current;
  const rows = query.basis === "recorded" ? view.recorded : snapshot?.entries ?? [];
  const gaps = new Set(snapshot?.gaps ?? ["not_closed"]);
  // 统一沿原期间服务期判定待调整，避免 recorded 口径误报或漏报。
  if (projected?.adjustmentPending) gaps.add("adjustment_pending");
  if (!interval && query.basis !== "recorded") gaps.add("outside_interval");
  let reason: CompositionAccountingGap | undefined;
  const restructuredBeforeVersionEnd = source.kind === "lot"
    && view.current.gaps.includes("lot_restructured")
    && view.exitedAt !== null
    && (effectiveTo === null || Date.parse(view.exitedAt) < Date.parse(effectiveTo));
  if (snapshot && Math.max(Date.parse(version.recordedAt), Date.parse(source.sourceRecordedAt)) > Date.parse(snapshot.observedAt))
    reason = "membership_unverified";
  else if (source.itemGroupId !== view.itemGroupId || source.unit !== view.unit || restructuredBeforeVersionEnd)
    reason = "source_changed";
  else if (quantity !== source.quantity || quantity !== view.quantity)
    reason = "partial_quantity";
  if (reason) gaps.add(reason);

  const identity = (row: AssetPeriodEntry) => JSON.stringify([row.source, row.sourceId, row.key, row.metric, row.month]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    const key = identity(row);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const entries: CompositionAccountingEntry[] = [];
  const unassigned: CompositionAccountingMember["unassigned"] = [];
  for (const row of rows) {
    if ((query.basis === "recorded" ? row.recordedMonth : row.month) !== query.month) throw invalid();
    const cost = originalCost(row, view.costs);
    const result = assignment(row, cost, membership, view, query.basis, rents);
    if (result === "outside_interval") continue;
    const entry: CompositionAccountingEntry = { ...row, taxBasis: entryTaxBasis(row, cost, view) };
    const issue = counts.get(identity(row)) !== 1 ? "source_conflict" : reason ?? (result === "assigned" ? null : result);
    if (issue) {
      gaps.add(issue);
      unassigned.push({ entry, reason: issue });
    } else {
      entries.push(entry);
    }
  }
  if (snapshot && !entries.length && !unassigned.length && !gaps.has("outside_interval")) gaps.add("no_entries");
  const groups = summarizeGroups(entries.map(entry => ({ currency: view.currency, entry })));
  return {
    source,
    quantity,
    currency: view.currency,
    periodVersion: snapshot?.version ?? null,
    observedAt: snapshot?.observedAt ?? null,
    changedAfterCutoff,
    closedSnapshotObservedAt: view.closed?.observedAt ?? null,
    adjustedSnapshotObservedAt: view.adjusted?.observedAt ?? null,
    gapAdjustment,
    interval,
    memberExitedAt: view.exitedAt,
    lotRestructuredAt: basisObj?.facts.restructuredAt ?? null,
    groups,
    entries,
    unassigned,
    gaps: [...gaps].sort(),
  };
}

function compositionGroups(members: CompositionAccountingMember[]): CompositionAccountingGroup[] {
  const items: Array<{ currency: string; entry: CompositionAccountingEntry }> = [];
  for (const { currency, entries } of members) {
    for (const entry of entries) {
      if (!currency) throw invalid();
      items.push({ currency, entry });
    }
  }
  return summarizeGroups(items);
}

function emptyWindowSummary(): CompositionWindowSummary {
  return {
    rent: null,
    rentReduction: null,
    maintenanceExpense: null,
    otherExpense: null,
    contribution: null,
    depreciation: null,
    impairment: null,
    afterDepreciation: null,
    received: null,
    refunded: null,
    voided: null,
    maintenancePaid: null,
    otherExpensePaid: null,
    netOperatingCash: null,
    disposalNetReceived: null,
    postExitCashIncludedCount: 0,
    preMembershipCashIncludedCount: 0,
    betweenMembershipsCashIncludedCount: 0,
    unassignedCount: 0,
    outsideIndependentCount: 0,
  };
}

/**
 * 收集该成员在截至 cutoff 之前所有组合历史版本中的逐段成员区间与当时真实数量：
 * - 历史段是否全量入组以当时冻结的 found.quantity === found.source.quantity 为准，绝不拿当前成员数量反推早期版本；
 * - 仅当相邻片段时间首尾相接且数量、来源总量、来源修订（sourceRevision）与完整状态全部一致时才合并连续经营跨度；
 * - 合并跨度内保留全部 subSegments，使每笔交易与资金仍精确落位到实际发生的真实组合版本（不会把纯改名后的新版交易记回旧版）。
 */
function collectMemberCompositionSegments(
  history: FixedCompositionEvent[],
  kind: "asset" | "lot",
  id: string,
  view: AssetPeriodView | null,
  cutoffMs: number,
): MemberSegment[] {
  const raw: MemberSegment[] = [];
  for (let i = 0; i < history.length; i++) {
    const event = history[i];
    if (event.action === "close") continue;
    const vStart = Date.parse(event.after.effectiveFrom);
    if (vStart > cutoffMs) continue;
    const found = event.after.members.find(m => m.source.kind === kind && m.source.id === id);
    if (!found) continue;
    const { effectiveTo } = versionEnding(history, i);
    const start = Math.max(vStart, Date.parse(found.source.effectiveFrom));
    const end = effectiveTo ? Date.parse(effectiveTo) : Infinity;
    if (start >= end) continue;
    const restructuredDuringSeg = view !== null
      && kind === "lot"
      && view.current.gaps.includes("lot_restructured")
      && view.exitedAt !== null
      && Date.parse(view.exitedAt) >= start
      && (effectiveTo === null || Date.parse(view.exitedAt) < Date.parse(effectiveTo));
    const sourceChangedAtSeg = view !== null
      && (found.source.itemGroupId !== view.itemGroupId || found.source.unit !== view.unit || restructuredDuringSeg);
    // 严格按当时版本冻结的来源数量核定本段是否全量入组，不引用后续版本的当前数量覆盖历史。
    const fullAtSegment = view !== null
      && !sourceChangedAtSeg
      && found.quantity === found.source.quantity;
    raw.push({
      start,
      end,
      quantity: found.quantity,
      sourceQuantity: found.source.quantity,
      sourceRevision: found.source.revision,
      fullAtSegment,
      revision: event.after.revision,
      revisions: [event.after.revision],
      subSegments: [{ revision: event.after.revision, start, end }],
    });
  }
  const merged: MemberSegment[] = [];
  for (const seg of raw) {
    const last = merged.at(-1);
    if (
      last
      && last.end === seg.start
      && last.quantity === seg.quantity
      && last.sourceQuantity === seg.sourceQuantity
      && last.sourceRevision === seg.sourceRevision
      && last.fullAtSegment === seg.fullAtSegment
    ) {
      last.end = seg.end;
      last.revisions.push(seg.revision);
      last.subSegments.push(...seg.subSegments);
    } else {
      merged.push({ ...seg, revisions: [...seg.revisions], subSegments: [...seg.subSegments] });
    }
  }
  return merged;
}

/** 在合并后的连续经营跨度中定位交易实际发生时所处的真实组合版本（以及跨纯改名连续版本时覆盖的全部版本）。 */
function resolveOccurredRevisions(
  seg: MemberSegment,
  startMs: number,
  endMs?: number,
): { revision: number; coveredRevisions: number[] } {
  const effectiveEnd = endMs !== undefined && Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 1;
  const covered: number[] = [];
  for (const sub of seg.subSegments) {
    if (startMs < sub.end && effectiveEnd > sub.start) {
      covered.push(sub.revision);
    }
  }
  if (!covered.length) {
    const exact = seg.subSegments.find(sub => startMs >= sub.start && startMs < sub.end) ?? seg.subSegments[0];
    return { revision: exact.revision, coveredRevisions: [exact.revision] };
  }
  return { revision: covered[0], coveredRevisions: covered };
}

/** 核对单笔现金分录对应的原订单行键、资金事件号、核销号与冲销号。 */
function parseOrderCashKey(entry: AssetPeriodEntry): {
  lineKey: string | null;
  cashEventId: string | null;
  allocationId: string | null;
  reversalId: string | null;
} {
  if (entry.source !== "order") return { lineKey: null, cashEventId: null, allocationId: null, reversalId: null };
  if (entry.metric === "rent") return { lineKey: entry.key, cashEventId: null, allocationId: null, reversalId: null };
  try {
    const parsed = JSON.parse(entry.key);
    if (Array.isArray(parsed) && typeof parsed[0] === "string") {
      return {
        lineKey: parsed[0],
        cashEventId: typeof parsed[1] === "string" ? parsed[1] : null,
        allocationId: typeof parsed[2] === "string" ? parsed[2] : null,
        reversalId: typeof parsed[3] === "string" ? parsed[3] : null,
      };
    }
  } catch {
    // 非标准格式保留 null，绝不猜测。
  }
  return { lineKey: null, cashEventId: null, allocationId: null, reversalId: null };
}

function classifyCashTiming(at: number, segments: readonly MemberSegment[]): CompositionCashTimingRelation {
  if (!segments.length) return "post_exit_collection";
  if (segments.some(seg => at >= seg.start && at < seg.end)) return "during_membership";
  if (at < segments[0].start) return "pre_membership_prepayment";
  const lastEnd = segments[segments.length - 1].end;
  if (at >= lastEnd) return "post_exit_collection";
  return "between_memberships";
}

interface MemberAttributionEvaluation {
  window: CompositionWindowSummary;
  /** 严格归属于本固定组合的真实经营与处置现金流（绝不含组套前、离组后或关闭后的独立经营资金）。 */
  compositionCashEntries: AssetPeriodEntry[];
  /** 是否存在归属不确定、部分批次或跨边界未证实的资金/成本原笔。 */
  hasUnverifiedCashAttribution: boolean;
  hasPostExitIndependentCash: boolean;
  attributions: CompositionAttributionRow[];
  /** 按税口径拆分的组合有效期间租金与费用（供 Phase 7 分税口径汇总）。 */
  windowByTaxBasis: Map<CompositionTaxBasis, { rents: number[]; expenses: number[] }>;
}

/**
 * 逐笔核对单个成员截至 cutoff 的全部经营与资金流水：
 * - 逐段校验历史数量与完整归属（部分批次段绝不计入组合）；
 * - 原订单行必须全部月份份额均完整落入全量成员段，其关联收款/退款/冲回才归属本组合；横跨多月仅部分落入的订单行，其收款记待归属；
 * - 原成本单按 (kind, id, classification, revision) 精确匹配，且全部费用月片均落入全量成员段，其经营实付才归属本组合；
 * - 区分入组前预收/预付、入组期间收付、两次入组之间收付、离组后/关闭后到账及独立经营资金。
 */
function evaluateMemberAttributions(
  memberInfo: { kind: "asset" | "lot"; id: string; label: string },
  segments: readonly MemberSegment[],
  lifetime: readonly AssetPeriodEntry[],
  view: AssetPeriodView,
  basisObj: CompositionMemberBasis,
  hasDep: boolean,
  rentsAll: RentIntervals,
  rentIndex: RentIntervalIndex,
  compositionTargetKeys: ReadonlySet<string>,
  cutoffMs: number,
  includeInAttributionTable: boolean,
): MemberAttributionEvaluation {
  const windowByTaxBasis = new Map<CompositionTaxBasis, { rents: number[]; expenses: number[] }>();
  const addWindowTax = (tax: CompositionTaxBasis, kind: "rent" | "expense", val: number) => {
    let bucket = windowByTaxBasis.get(tax);
    if (!bucket) {
      bucket = { rents: [], expenses: [] };
      windowByTaxBasis.set(tax, bucket);
    }
    if (kind === "rent") bucket.rents.push(val);
    else bucket.expenses.push(val);
  };

  if (!segments.length) {
    return {
      window: emptyWindowSummary(),
      compositionCashEntries: [],
      hasUnverifiedCashAttribution: false,
      hasPostExitIndependentCash: false,
      attributions: [],
      windowByTaxBasis,
    };
  }

  const zone = view.timeZone;
  const fullSegments = segments.filter(s => s.fullAtSegment);
  const partialSegments = segments.filter(s => !s.fullAtSegment);
  const firstSegStart = segments[0].start;
  const lastSegEnd = segments[segments.length - 1].end;

  const classifyOutsideReason = (atMs: number): string => {
    if (atMs < firstSegStart) return "outside_pre_composition";
    if (atMs >= lastSegEnd) return "outside_post_exit_or_close";
    return "outside_between_stints";
  };

  // 逐段核对单笔服务月原笔：精确定位真实发生版本（含覆盖的纯改名连续版本），区分归属全量段、部分批次段、跨边界/待核与明确组合外。
  const evaluateAgainstSegments = (
    row: AssetPeriodEntry,
    cost: AssetPeriodCost | undefined,
  ): {
    verdict: "attributed" | "unassigned" | "outside";
    revision: number | null;
    coveredRevisions: number[];
    reason: string | null;
  } => {
    const occMs = Date.parse(row.occurredAt);
    let spanStart = occMs;
    let spanEnd: number | undefined;
    if (row.metric === "rent") {
      const rf = rentsAll.get(JSON.stringify([row.sourceId, row.key, row.revision, row.month]));
      if (rf) {
        const mStart = Date.parse(periodInstant(row.month, zone));
        const mEnd = Date.parse(periodInstant(addAccountingMonths(row.month, 1), zone));
        spanStart = Math.max(rf.start, mStart);
        spanEnd = Math.min(rf.end, mEnd);
      }
    } else if (cost) {
      spanStart = Date.parse(cost.serviceFrom);
      spanEnd = Date.parse(cost.serviceTo);
    }

    for (const seg of fullSegments) {
      const verdict = assignment(row, cost, seg, view, "current", rentsAll);
      if (verdict === "assigned") {
        const resolved = resolveOccurredRevisions(seg, spanStart, spanEnd);
        return { verdict: "attributed", revision: resolved.revision, coveredRevisions: resolved.coveredRevisions, reason: null };
      }
    }
    for (const seg of partialSegments) {
      const verdict = assignment(row, cost, seg, view, "current", rentsAll);
      if (verdict !== "outside_interval") {
        const resolved = resolveOccurredRevisions(seg, spanStart, spanEnd);
        return { verdict: "unassigned", revision: resolved.revision, coveredRevisions: resolved.coveredRevisions, reason: "partial_quantity" };
      }
    }
    for (const seg of fullSegments) {
      const verdict = assignment(row, cost, seg, view, "current", rentsAll);
      if (verdict === "crosses_revision" || verdict === "service_interval_unverified") {
        const resolved = resolveOccurredRevisions(seg, spanStart, spanEnd);
        return { verdict: "unassigned", revision: resolved.revision, coveredRevisions: resolved.coveredRevisions, reason: verdict };
      }
    }
    return { verdict: "outside", revision: null, coveredRevisions: [], reason: classifyOutsideReason(spanStart) };
  };

  // 1. 聚合每条原订单行 (orderId, lineKey) 全部月份分片的归属结论（含历史截止之后的原始分期切片，防止截断后把跨界行误判为整笔归属）。
  const orderLineStatus = new Map<string, {
    allIn: boolean;
    anyIn: boolean;
    anyUnassigned: boolean;
    revision: number | null;
    coveredRevisions: number[];
    hasOutOfCutoffSlice: boolean;
  }>();
  // 聚合每张原成本单 (kind, id, classification, revision) 全部费用分片的归属结论。
  const costKeyStatus = new Map<string, {
    allIn: boolean;
    anyIn: boolean;
    anyUnassigned: boolean;
    revision: number | null;
    coveredRevisions: number[];
  }>();

  const entryResults = new Map<AssetPeriodEntry, {
    verdict: "attributed" | "unassigned" | "outside";
    revision: number | null;
    coveredRevisions: number[];
    reason: string | null;
    timing: CompositionCashTimingRelation | null;
  }>();

  for (const row of lifetime) {
    if (row.metric !== "rent" && row.metric !== "expense") continue;
    const cost = originalCost(row, view.costs);
    const res = evaluateAgainstSegments(row, cost);
    entryResults.set(row, { ...res, timing: null });
    if (row.metric === "rent" && row.source === "order") {
      const k = JSON.stringify([row.sourceId, row.key]);
      const st = orderLineStatus.get(k) ?? {
        allIn: true,
        anyIn: false,
        anyUnassigned: false,
        revision: res.revision,
        coveredRevisions: res.coveredRevisions,
        hasOutOfCutoffSlice: false,
      };
      if (res.verdict === "attributed") {
        st.anyIn = true;
        if (st.revision === null) {
          st.revision = res.revision;
          st.coveredRevisions = res.coveredRevisions;
        }
      } else {
        st.allIn = false;
        if (res.verdict === "unassigned") st.anyUnassigned = true;
      }
      orderLineStatus.set(k, st);
    } else if (row.metric === "expense") {
      const k = JSON.stringify([row.source, row.sourceId, "expense", row.revision]);
      const st = costKeyStatus.get(k) ?? {
        allIn: true,
        anyIn: false,
        anyUnassigned: false,
        revision: res.revision,
        coveredRevisions: res.coveredRevisions,
      };
      if (res.verdict === "attributed") {
        st.anyIn = true;
        if (st.revision === null) {
          st.revision = res.revision;
          st.coveredRevisions = res.coveredRevisions;
        }
      } else {
        st.allIn = false;
        if (res.verdict === "unassigned") st.anyUnassigned = true;
      }
      costKeyStatus.set(k, st);
    }
  }

  // 检查每条原订单行的完整原始租期分片（不受 cutoff 截断）：若存在任何原始分片落在全量成员跨度之外，不能把该行关联整笔资金判为全部归属。
  for (const [k, st] of orderLineStatus) {
    if (!st.allIn) continue;
    const [orderId, lineKey] = JSON.parse(k) as [string, string];
    const fullSlices = rentIndex.fullLineSlices(memberInfo.kind, memberInfo.id, orderId, lineKey);
    for (const s of fullSlices) {
      const mStart = Date.parse(periodInstant(s.month, zone));
      const mEnd = Date.parse(periodInstant(addAccountingMonths(s.month, 1), zone));
      const sliceStart = Math.max(s.start, mStart);
      const sliceEnd = Math.min(s.end, mEnd);
      const insideFull = fullSegments.some(seg => sliceStart >= seg.start && sliceEnd <= seg.end);
      if (!insideFull) {
        st.allIn = false;
        st.hasOutOfCutoffSlice = true;
        break;
      }
    }
  }

  // 2. 核定租金收款/退款/冲销、经营实付、资本投入与处置回款的逐笔归属。
  const matched: AssetPeriodEntry[] = [];
  const compositionCashEntries: AssetPeriodEntry[] = [];
  const attributedAllocationIds = new Set<string>();
  let unassignedCount = 0;
  let outsideIndependentCount = 0;
  let postExitCashIncludedCount = 0;
  let preMembershipCashIncludedCount = 0;
  let betweenMembershipsCashIncludedCount = 0;
  let hasUnverifiedCashAttribution = false;
  let hasPostExitIndependentCash = false;

  // 预先收集组合有效期内实际发生交接的处置单号（仅当交接发生在全量成员段内时，其实际处置净回款归属本组合，并定位真实发生版本）。
  const inWindowDisposalExitIds = new Map<string, { revision: number; coveredRevisions: number[] }>();
  const uncertainDisposalExitIds = new Set<string>();
  for (const handover of basisObj.facts.handovers) {
    const at = Date.parse(handover.handedOverAt);
    if (at > cutoffMs) continue;
    const fullSeg = fullSegments.find(seg => at >= seg.start && at < seg.end);
    if (fullSeg) {
      inWindowDisposalExitIds.set(handover.exitId, resolveOccurredRevisions(fullSeg, at));
    } else if (partialSegments.some(seg => at >= seg.start && at < seg.end)) {
      uncertainDisposalExitIds.add(handover.exitId);
    }
  }

  // 先核定 received 与 refunded，记录已归属的原核销 ID（供 voided 冲回精确关联原核销）。
  for (const row of lifetime) {
    if (row.metric !== "received") continue;
    const parsed = parseOrderCashKey(row);
    const lineSt = parsed.lineKey !== null ? orderLineStatus.get(JSON.stringify([row.sourceId, parsed.lineKey])) : undefined;
    if (lineSt && lineSt.allIn && lineSt.anyIn && parsed.allocationId) {
      attributedAllocationIds.add(parsed.allocationId);
    }
  }

  for (const row of lifetime) {
    if (row.metric === "rent" || row.metric === "expense") {
      const res = entryResults.get(row)!;
      if (res.verdict === "attributed") {
        matched.push(row);
        const tax = entryTaxBasis(row, originalCost(row, view.costs), view);
        addWindowTax(tax, row.metric === "rent" ? "rent" : "expense", row.amount);
      } else if (res.verdict === "unassigned") {
        unassignedCount += 1;
      } else {
        outsideIndependentCount += 1;
      }
      continue;
    }

    const at = Date.parse(row.occurredAt);
    const timing = classifyCashTiming(at, segments);

    if (row.metric === "received" || row.metric === "refunded" || row.metric === "voided") {
      const parsed = parseOrderCashKey(row);
      const lineSt = parsed.lineKey !== null ? orderLineStatus.get(JSON.stringify([row.sourceId, parsed.lineKey])) : undefined;
      if (row.metric === "voided" && parsed.allocationId && !attributedAllocationIds.has(parsed.allocationId) && (!lineSt || !lineSt.allIn)) {
        // 核销冲回缺少对应的组合已归属原核销依据，明确标为 cash_reversal_unlinked。
        if (lineSt && (lineSt.anyIn || lineSt.anyUnassigned)) {
          unassignedCount += 1;
          hasUnverifiedCashAttribution = true;
          entryResults.set(row, {
            verdict: "unassigned",
            revision: lineSt.revision,
            coveredRevisions: lineSt.coveredRevisions,
            reason: "cash_reversal_unlinked",
            timing,
          });
        } else {
          outsideIndependentCount += 1;
          if (at >= lastSegEnd || (at >= firstSegStart && timing === "between_memberships")) {
            hasPostExitIndependentCash = true;
          }
          entryResults.set(row, { verdict: "outside", revision: null, coveredRevisions: [], reason: classifyOutsideReason(at), timing });
        }
        continue;
      }
      if (lineSt && lineSt.allIn && lineSt.anyIn) {
        matched.push(row);
        compositionCashEntries.push(row);
        if (timing === "post_exit_collection") postExitCashIncludedCount += 1;
        else if (timing === "pre_membership_prepayment") preMembershipCashIncludedCount += 1;
        else if (timing === "between_memberships") betweenMembershipsCashIncludedCount += 1;
        entryResults.set(row, {
          verdict: "attributed",
          revision: lineSt.revision,
          coveredRevisions: lineSt.coveredRevisions,
          reason: null,
          timing,
        });
      } else if (lineSt && (lineSt.anyIn || lineSt.anyUnassigned)) {
        // 原订单行横跨多个营业月且仅部分月份属于组合，缺少逐月资金依据，绝不把整笔回款全算入组合。
        unassignedCount += 1;
        hasUnverifiedCashAttribution = true;
        entryResults.set(row, {
          verdict: "unassigned",
          revision: lineSt.revision,
          coveredRevisions: lineSt.coveredRevisions,
          reason: "partial_order_line_overlap",
          timing,
        });
      } else {
        outsideIndependentCount += 1;
        if (at >= lastSegEnd || (at >= firstSegStart && timing === "between_memberships")) {
          hasPostExitIndependentCash = true;
        }
        entryResults.set(row, { verdict: "outside", revision: null, coveredRevisions: [], reason: classifyOutsideReason(at), timing });
      }
      continue;
    }

    if (row.metric === "expensePaid") {
      const costSt = costKeyStatus.get(JSON.stringify([row.source, row.sourceId, "expense", row.revision]));
      if (costSt && costSt.allIn && costSt.anyIn) {
        matched.push(row);
        compositionCashEntries.push(row);
        if (timing === "post_exit_collection") postExitCashIncludedCount += 1;
        else if (timing === "pre_membership_prepayment") preMembershipCashIncludedCount += 1;
        else if (timing === "between_memberships") betweenMembershipsCashIncludedCount += 1;
        entryResults.set(row, {
          verdict: "attributed",
          revision: costSt.revision,
          coveredRevisions: costSt.coveredRevisions,
          reason: null,
          timing,
        });
      } else if (costSt && (costSt.anyIn || costSt.anyUnassigned)) {
        unassignedCount += 1;
        hasUnverifiedCashAttribution = true;
        entryResults.set(row, {
          verdict: "unassigned",
          revision: costSt.revision,
          coveredRevisions: costSt.coveredRevisions,
          reason: "partial_cost_voucher_overlap",
          timing,
        });
      } else {
        outsideIndependentCount += 1;
        if (at >= lastSegEnd) hasPostExitIndependentCash = true;
        entryResults.set(row, { verdict: "outside", revision: null, coveredRevisions: [], reason: classifyOutsideReason(at), timing });
      }
      continue;
    }

    if (row.metric === "disposal") {
      const exitRev = inWindowDisposalExitIds.get(row.sourceId);
      if (exitRev !== undefined) {
        matched.push(row);
        compositionCashEntries.push(row);
        if (timing === "post_exit_collection") postExitCashIncludedCount += 1;
        entryResults.set(row, {
          verdict: "attributed",
          revision: exitRev.revision,
          coveredRevisions: exitRev.coveredRevisions,
          reason: null,
          timing,
        });
      } else if (uncertainDisposalExitIds.has(row.sourceId)) {
        unassignedCount += 1;
        hasUnverifiedCashAttribution = true;
        entryResults.set(row, {
          verdict: "unassigned",
          revision: null,
          coveredRevisions: [],
          reason: "disposal_partial_quantity_unattributed",
          timing,
        });
      } else {
        outsideIndependentCount += 1;
        if (at >= lastSegEnd) hasPostExitIndependentCash = true;
        entryResults.set(row, { verdict: "outside", revision: null, coveredRevisions: [], reason: classifyOutsideReason(at), timing });
      }
      continue;
    }

    if (row.metric === "capital" || row.metric === "capitalPaid") {
      const cost = originalCost(row, view.costs);
      const refTime = cost ? Date.parse(cost.serviceFrom) : at;
      const fullSeg = fullSegments.find(seg => refTime >= seg.start && refTime < seg.end);
      if (fullSeg && refTime >= firstSegStart) {
        const resolved = resolveOccurredRevisions(fullSeg, refTime);
        if (row.metric === "capitalPaid") compositionCashEntries.push(row);
        entryResults.set(row, {
          verdict: "attributed",
          revision: resolved.revision,
          coveredRevisions: resolved.coveredRevisions,
          reason: null,
          timing,
        });
      } else if (partialSegments.some(seg => refTime >= seg.start && refTime < seg.end)) {
        unassignedCount += 1;
        if (row.metric === "capitalPaid") hasUnverifiedCashAttribution = true;
        entryResults.set(row, {
          verdict: "unassigned",
          revision: null,
          coveredRevisions: [],
          reason: "capital_partial_quantity_unattributed",
          timing,
        });
      } else {
        outsideIndependentCount += 1;
        entryResults.set(row, {
          verdict: "outside",
          revision: null,
          coveredRevisions: [],
          reason: refTime < firstSegStart ? "capital_unattributed_pre_composition" : classifyOutsideReason(refTime),
          timing,
        });
      }
    }
  }

  // 3. 核定管理折旧与减值切片归属（仅在全量成员段内归属，部分批次或跨边界记待核）。
  const depMatched: number[] = [];
  const impMatched: number[] = [];
  if (hasDep && view.depreciation) {
    for (const slice of view.depreciation.schedule) {
      const policy = view.depreciation.policies.find(p => p.revision === slice.revision);
      if (!policy) continue;
      const startDay = [slice.month + "-01", policy.startDate].sort()[1];
      const startAt = businessInstantAt(startDay, 0, zone);
      const stopDay = businessDateKeyFromIndex(businessDayIndex(new Date(startAt).toISOString(), zone) + slice.days);
      const endAt = businessInstantAt(stopDay, 0, zone);
      const fullyInsideFull = fullSegments.some(seg => startAt >= seg.start && endAt <= seg.end);
      const overlapsAny = segments.some(seg => startAt < seg.end && endAt > seg.start);
      if (fullyInsideFull) {
        if (slice.expense) depMatched.push(slice.expense);
        if (slice.impairment) impMatched.push(slice.impairment);
      } else if (overlapsAny) {
        unassignedCount += 1;
      }
    }
  }

  const rent = sumMetric(matched.filter(r => r.metric === "rent"));
  const rentReduction = sumMetric(matched.filter(r => r.metric === "rent" && r.key.startsWith('["reduction",')));
  const maintenanceExpense = sumMetric(matched.filter(r => r.metric === "expense" && r.source === "work_order"));
  const otherExpense = sumMetric(matched.filter(r => r.metric === "expense" && r.source !== "work_order"));
  const totalExpense = sumMetric(matched.filter(r => r.metric === "expense"));
  const contribution = rent === null && totalExpense === null ? null : sumMoney([rent ?? 0, -(totalExpense ?? 0)]);
  const depreciation = sumNumbers(depMatched);
  const impairment = sumNumbers(impMatched);
  const afterDepreciation = hasDep && (rent !== null || totalExpense !== null || depreciation !== null || impairment !== null)
    ? sumMoney([rent ?? 0, -(totalExpense ?? 0), -(depreciation ?? 0), -(impairment ?? 0)])
    : null;
  const received = sumMetric(matched.filter(r => r.metric === "received"));
  const refunded = sumMetric(matched.filter(r => r.metric === "refunded"));
  const voided = sumMetric(matched.filter(r => r.metric === "voided"));
  const maintenancePaid = sumMetric(matched.filter(r => r.metric === "expensePaid" && r.source === "work_order"));
  const otherExpensePaid = sumMetric(matched.filter(r => r.metric === "expensePaid" && r.source !== "work_order"));
  const opCash = matched.filter(r => ["received", "refunded", "voided", "expensePaid"].includes(r.metric));
  const netOperatingCash = opCash.length
    ? sumMoney(opCash.map(r => r.metric === "received" ? r.amount : -r.amount))
    : null;
  const disposalNetReceived = sumMetric(matched.filter(r => r.metric === "disposal"));

  // 4. 构造逐笔核对行（原已确认份额 = attributed / unassigned / outside 唯一落位，不补差造平）。
  const attributions: CompositionAttributionRow[] = [];
  if (includeInAttributionTable) {
    for (const row of lifetime) {
      const res = entryResults.get(row);
      if (!res) continue;
      const cost = originalCost(row, view.costs);
      const parsedCash = parseOrderCashKey(row);
      let serviceStartAt: string | null = null;
      let serviceEndAt: string | null = null;
      if (row.metric === "rent") {
        const rf = rentsAll.get(JSON.stringify([row.sourceId, row.key, row.revision, row.month]));
        if (rf) {
          serviceStartAt = new Date(rf.start).toISOString();
          serviceEndAt = new Date(rf.end).toISOString();
        }
      } else if (cost) {
        serviceStartAt = cost.serviceFrom;
        serviceEndAt = cost.serviceTo;
      }
      attributions.push({
        id: `attr:${entryFactKey(memberInfo.kind, memberInfo.id, row)}`,
        sourceType: row.source,
        sourceId: row.sourceId,
        sourceRevision: row.revision,
        key: row.key,
        metric: row.metric,
        currency: view.currency,
        taxBasis: entryTaxBasis(row, cost, view),
        orderId: row.source === "order" ? row.sourceId : null,
        orderLineKey: parsedCash.lineKey,
        cashEventId: parsedCash.cashEventId,
        allocationId: parsedCash.allocationId,
        reversalId: parsedCash.reversalId,
        serviceStartAt,
        serviceEndAt,
        occurredAt: row.occurredAt,
        recordedAt: row.recordedAt,
        month: row.month,
        recordedMonth: row.recordedMonth,
        memberKind: memberInfo.kind,
        memberId: memberInfo.id,
        memberLabel: memberInfo.label,
        compositionRevision: res.revision,
        coveredRevisions: res.coveredRevisions,
        memberPeriodVersion: view.revision,
        originalAmount: row.amount,
        attributedAmount: res.verdict === "attributed" ? row.amount : null,
        unassignedAmount: res.verdict === "unassigned" ? row.amount : null,
        outsideAmount: res.verdict === "outside" ? row.amount : null,
        verdict: res.verdict,
        cashTimingRelation: res.timing,
        reason: res.reason,
        orderHasOtherTargets: row.source === "order" ? rentIndex.orderHasOtherTargets(row.sourceId, compositionTargetKeys) : false,
      });
    }
  }

  return {
    window: {
      rent,
      rentReduction,
      maintenanceExpense,
      otherExpense,
      contribution,
      depreciation,
      impairment,
      afterDepreciation,
      received,
      refunded,
      voided,
      maintenancePaid,
      otherExpensePaid,
      netOperatingCash,
      disposalNetReceived,
      postExitCashIncludedCount,
      preMembershipCashIncludedCount,
      betweenMembershipsCashIncludedCount,
      unassignedCount,
      outsideIndependentCount,
    },
    compositionCashEntries,
    hasUnverifiedCashAttribution,
    hasPostExitIndependentCash,
    attributions,
    windowByTaxBasis,
  };
}

function summarizeWindowTotals(
  items: readonly CompositionWindowSummary[],
  hasMixedTaxBasis: boolean,
): CompositionWindowSummary {
  const pickSum = (pick: (w: CompositionWindowSummary) => number | null) => {
    const vals = items.map(pick).filter((v): v is number => v !== null);
    return vals.length ? sumMoney(vals) : null;
  };
  return {
    rent: pickSum(w => w.rent),
    rentReduction: pickSum(w => w.rentReduction),
    maintenanceExpense: pickSum(w => w.maintenanceExpense),
    otherExpense: pickSum(w => w.otherExpense),
    // 混合税口径在缺少换算依据时禁止合成完整经营贡献与折旧后贡献，改由分税口径行展示。
    contribution: hasMixedTaxBasis ? null : pickSum(w => w.contribution),
    depreciation: pickSum(w => w.depreciation),
    impairment: pickSum(w => w.impairment),
    afterDepreciation: hasMixedTaxBasis ? null : pickSum(w => w.afterDepreciation),
    received: pickSum(w => w.received),
    refunded: pickSum(w => w.refunded),
    voided: pickSum(w => w.voided),
    maintenancePaid: pickSum(w => w.maintenancePaid),
    otherExpensePaid: pickSum(w => w.otherExpensePaid),
    netOperatingCash: pickSum(w => w.netOperatingCash),
    disposalNetReceived: pickSum(w => w.disposalNetReceived),
    postExitCashIncludedCount: items.reduce((acc, w) => acc + w.postExitCashIncludedCount, 0),
    preMembershipCashIncludedCount: items.reduce((acc, w) => acc + w.preMembershipCashIncludedCount, 0),
    betweenMembershipsCashIncludedCount: items.reduce((acc, w) => acc + w.betweenMembershipsCashIncludedCount, 0),
    unassignedCount: items.reduce((acc, w) => acc + w.unassignedCount, 0),
    outsideIndependentCount: items.reduce((acc, w) => acc + w.outsideIndependentCount, 0),
  };
}

/** 从同事务批读的 operatingBasis 投影三口径投入、逐笔归属、已换出成员与跨版本并列对照。 */
function buildCompositionInvestmentAndAttributions(
  history: FixedCompositionEvent[],
  version: FixedComposition,
  effectiveTo: string | null,
  queryBasis: Query["basis"],
  period: Period,
  basisByKey: ReadonlyMap<string, CompositionMemberBasis | null>,
  viewsByKey: ReadonlyMap<string, AssetPeriodView | null>,
  rentIndex: RentIntervalIndex,
  historicalCutoffIso: string,
): { investment: CompositionInvestmentSummary; attributions: CompositionAttributionRow[] } {
  const cutoff = Math.min(Date.parse(period.endAt) - 1, Date.parse(period.observedAt));
  const asOf = new Date(cutoff).toISOString();
  // 只纳入截至所选期末之前已经生效的历史版本，避免历史月份展示未来发生的重组变化。
  const nonCloseEventsUntilCutoff = history
    .map((event, idx) => ({ event, idx }))
    .filter(({ event }) => event.action !== "close" && Date.parse(event.after.effectiveFrom) <= cutoff);
  const compositionEstablishedAt = nonCloseEventsUntilCutoff[0]?.event.after.effectiveFrom ?? version.effectiveFrom;
  const establishedMs = Date.parse(compositionEstablishedAt);
  const establishedDateKey = businessDateKey(compositionEstablishedAt, period.timeZone);
  const hasMemberStructureChanges = hasTrueMemberStructureChanges(nonCloseEventsUntilCutoff);

  const compositionTargetKeys = new Set<string>();
  for (const { event } of nonCloseEventsUntilCutoff) {
    for (const m of event.after.members) {
      compositionTargetKeys.add(m.source.kind === "lot" ? `lot:${m.source.id}` : m.source.id);
    }
  }

  const memberItems: Array<{
    item: CompositionMemberInvestment;
    compositionCashEntries: AssetPeriodEntry[];
    hasUnverifiedCashAttribution: boolean;
    lifetimeTaxMap: Map<CompositionTaxBasis, { capital: number[]; rents: number[]; expenses: number[] }>;
    windowTaxMap: Map<CompositionTaxBasis, { rents: number[]; expenses: number[] }>;
  }> = [];
  const allAttributions: CompositionAttributionRow[] = [];
  const allMissing = new Set<string>();
  let hasPostPeriodSourceChanges = false;
  const currentMemberKeys = new Set(version.members.map(m => memberKey(m.source.kind, m.source.id)));

  for (const member of version.members) {
    const key = memberKey(member.source.kind, member.source.id);
    const basis = basisByKey.get(key) ?? null;
    const view = viewsByKey.get(key) ?? null;
    if (!basis || !view) {
      allMissing.add("currency_missing");
      memberItems.push({
        compositionCashEntries: [],
        hasUnverifiedCashAttribution: true,
        lifetimeTaxMap: new Map(),
        windowTaxMap: new Map(),
        item: {
          kind: member.source.kind,
          id: member.source.id,
          label: member.source.label,
          unit: member.source.unit,
          quantity: member.quantity,
          sourceQuantity: member.source.quantity,
          fullMemberIncluded: false,
          hadHistoricalPartialQuantity: false,
          currency: null,
          taxBases: [],
          changedAfterCutoff: false,
          memberExitedAt: null,
          lotRestructuredAt: null,
          hasPreCompositionCapital: false,
          hasPreCompositionRent: false,
          hasPreCompositionCash: false,
          hasPostExitIndependentCash: false,
          capitalConfirmed: null,
          capitalPaid: null,
          capitalOutstanding: null,
          capitalPaymentStatus: "not_applicable",
          lifetimeRent: null,
          lifetimeRentReduction: null,
          lifetimeReceived: null,
          lifetimeRefunded: null,
          lifetimeVoided: null,
          lifetimeMaintenanceExpense: null,
          lifetimeOtherExpense: null,
          lifetimeMaintenancePaid: null,
          lifetimeOtherExpensePaid: null,
          lifetimeDepreciation: null,
          lifetimeImpairment: null,
          lifetimeContribution: null,
          lifetimeAfterDepreciation: null,
          lifetimeNetOperatingCash: null,
          disposalSaleAmount: null,
          disposalNetReceived: null,
          disposalRefunded: null,
          disposalOutstanding: null,
          bookValueRemaining: null,
          bookValueDisposed: null,
          compositionWindow: emptyWindowSummary(),
          payback: null,
          paybackAtFirstCovered: null,
          missingEvidence: ["currency_missing"],
        },
      });
      continue;
    }

    const changedAfter = basis.changedAfter(historicalCutoffIso);
    if (changedAfter) hasPostPeriodSourceChanges = true;
    const restructuredBeforeVersionEnd = member.source.kind === "lot"
      && view.current.gaps.includes("lot_restructured")
      && view.exitedAt !== null
      && (effectiveTo === null || Date.parse(view.exitedAt) < Date.parse(effectiveTo));
    const sourceChanged = member.source.itemGroupId !== view.itemGroupId
      || member.source.unit !== view.unit
      || restructuredBeforeVersionEnd;
    const fullMemberIncluded = !sourceChanged
      && member.quantity === member.source.quantity
      && member.quantity === view.quantity;

    const cumulativeGaps = accountingGapCodes(basis.facts, Number.NEGATIVE_INFINITY, cutoff + 1, period.observedAt);
    const paymentGaps = new Set<string>();
    const payments = basis.facts.inheritedPayments.concat(basis.events.flatMap(row => paymentOf(row) ?? []));
    const allEntries = [
      ...operatingEntries(basis.facts, period.observedAt),
      ...paymentEntries(basis.facts.costs.map(row => ({ ...row })), payments, period.timeZone, paymentGaps, cutoff),
    ];
    for (const code of paymentGaps) cumulativeGaps.add(code);
    for (const code of view.current.gaps) {
      if (code.startsWith("depreciation_")) cumulativeGaps.add(code);
    }
    if (!basis.access.depreciation) cumulativeGaps.add("depreciation_permission_missing");
    if (sourceChanged) cumulativeGaps.add("source_changed");
    else if (!fullMemberIncluded) cumulativeGaps.add("partial_quantity");
    if (changedAfter) cumulativeGaps.add("source_changed_after_cutoff");

    const lifetime = allEntries.filter(row => Date.parse(row.occurredAt) <= cutoff);

    const hasPreCompositionCapital = basis.facts.costs.some(
      cost => cost.classification === "capital" && Date.parse(cost.serviceFrom) < establishedMs,
    ) || lifetime.some(row => row.metric === "capitalPaid" && Date.parse(row.occurredAt) < establishedMs);
    const hasPreCompositionRent = lifetime.some(
      row => row.metric === "rent" && Date.parse(row.occurredAt) < establishedMs,
    );
    const hasPreCompositionCash = lifetime.some(
      row => ["received", "refunded", "voided", "expensePaid", "disposal"].includes(row.metric)
        && Date.parse(row.occurredAt) < establishedMs,
    );

    const taxBaseSet = new Set<CompositionTaxBasis>();
    const lifetimeTaxMap = new Map<CompositionTaxBasis, { capital: number[]; rents: number[]; expenses: number[] }>();
    const addLifetimeTax = (tax: CompositionTaxBasis, field: "capital" | "rents" | "expenses", amt: number) => {
      let b = lifetimeTaxMap.get(tax);
      if (!b) {
        b = { capital: [], rents: [], expenses: [] };
        lifetimeTaxMap.set(tax, b);
      }
      b[field].push(amt);
    };
    for (const row of lifetime) {
      if (row.source === "depreciation") continue;
      const tax = entryTaxBasis(row, originalCost(row, view.costs), view);
      taxBaseSet.add(tax);
      if (row.metric === "capital") addLifetimeTax(tax, "capital", row.amount);
      else if (row.metric === "rent") addLifetimeTax(tax, "rents", row.amount);
      else if (row.metric === "expense") addLifetimeTax(tax, "expenses", row.amount);
    }

    const capitalConfirmed = sumMetric(lifetime.filter(row => row.metric === "capital"));
    const capitalPaid = sumMetric(lifetime.filter(row => row.metric === "capitalPaid"));
    let capitalPaymentStatus: CompositionCapitalPaymentStatus;
    let capitalOutstanding: number | null = null;
    if (capitalConfirmed === null || capitalConfirmed === 0) {
      capitalPaymentStatus = "not_applicable";
    } else if (
      paymentGaps.has("payment_conflict")
      || paymentGaps.has("payment_source_changed")
      || cumulativeGaps.has("lot_payment_unassigned")
    ) {
      capitalPaymentStatus = "payment_evidence_incomplete";
    } else if (capitalPaid === null) {
      capitalPaymentStatus = "no_payment_record";
    } else {
      capitalOutstanding = sumMoney([capitalConfirmed, -capitalPaid]);
      capitalPaymentStatus = capitalOutstanding === 0 ? "verified_settled" : "verified_unpaid_balance";
    }

    const lifetimeRent = sumMetric(lifetime.filter(row => row.metric === "rent"));
    const lifetimeRentReduction = sumMetric(lifetime.filter(row => row.metric === "rent" && row.key.startsWith('["reduction",')));
    const lifetimeReceived = sumMetric(lifetime.filter(row => row.metric === "received"));
    const lifetimeRefunded = sumMetric(lifetime.filter(row => row.metric === "refunded"));
    const lifetimeVoided = sumMetric(lifetime.filter(row => row.metric === "voided"));
    const lifetimeMaintenanceExpense = sumMetric(lifetime.filter(row => row.metric === "expense" && row.source === "work_order"));
    const lifetimeOtherExpense = sumMetric(lifetime.filter(row => row.metric === "expense" && row.source !== "work_order"));
    const lifetimeMaintenancePaid = sumMetric(lifetime.filter(row => row.metric === "expensePaid" && row.source === "work_order"));
    const lifetimeOtherExpensePaid = sumMetric(lifetime.filter(row => row.metric === "expensePaid" && row.source !== "work_order"));
    const totalExpense = sumMetric(lifetime.filter(row => row.metric === "expense"));

    const hasDep = basis.access.depreciation && view.depreciation !== null;
    const depInvalidated = view.current.gaps.includes("depreciation_cost_changed")
      || view.current.gaps.includes("depreciation_handover_changed");
    const lifetimeDepreciation = hasDep && view.depreciation!.schedule.length ? view.depreciation!.accumulated : null;
    const impairmentSlices = hasDep ? view.depreciation!.schedule.filter(row => row.impairment > 0) : [];
    const lifetimeImpairment = impairmentSlices.length ? sumMoney(impairmentSlices.map(row => row.impairment)) : null;

    const lifetimeContribution = lifetimeRent === null && totalExpense === null
      ? null
      : sumMoney([lifetimeRent ?? 0, -(totalExpense ?? 0)]);
    const lifetimeAfterDepreciation = hasDep
      && (lifetimeRent !== null || totalExpense !== null || lifetimeDepreciation !== null || lifetimeImpairment !== null)
      ? sumMoney([lifetimeRent ?? 0, -(totalExpense ?? 0), -(lifetimeDepreciation ?? 0), -(lifetimeImpairment ?? 0)])
      : null;

    const opCashRows = lifetime.filter(row => ["received", "refunded", "voided", "expensePaid"].includes(row.metric));
    const lifetimeNetOperatingCash = opCashRows.length
      ? sumMoney(opCashRows.map(row => row.metric === "received" ? row.amount : -row.amount))
      : null;

    const saleAmounts = view.handovers.map(h => h.saleAmount).filter((value): value is number => value !== null);
    const disposalSaleAmount = sumNumbers(saleAmounts);
    const netReceiveds = view.handovers.map(h => h.netReceived).filter((value): value is number => value !== null);
    const disposalNetReceived = sumNumbers(netReceiveds);
    const disposalRefundRows = basis.facts.handovers
      .filter(h => Date.parse(h.handedOverAt) <= cutoff)
      .flatMap(h => h.payments.filter(p => Date.parse(p.occurredAt) <= cutoff && p.amount < 0));
    const disposalRefunded = disposalRefundRows.length ? sumMoney(disposalRefundRows.map(p => -p.amount)) : null;
    const outstandings = view.handovers.map(h => h.outstanding).filter((value): value is number => value !== null);
    const disposalOutstanding = sumNumbers(outstandings);

    const bookValueRemaining = hasDep && !depInvalidated ? view.depreciation!.remainingBookValue : null;
    const bookValueDisposed = hasDep && !depInvalidated ? view.depreciation!.disposedBookValue : null;

    // 逐段核对历史真实数量与区间，防止后期全量覆盖早期部分批次事实。
    const segments = collectMemberCompositionSegments(history, member.source.kind, member.source.id, view, cutoff);
    const hadHistoricalPartialQuantity = segments.some(s => !s.fullAtSegment);
    const evalRes = evaluateMemberAttributions(
      { kind: member.source.kind, id: member.source.id, label: member.source.label },
      segments,
      lifetime,
      view,
      basis,
      hasDep,
      rentIndex.forMemberAll(member.source.kind, member.source.id),
      rentIndex,
      compositionTargetKeys,
      cutoff,
      true,
    );
    allAttributions.push(...evalRes.attributions);

    // 首次现金覆盖当日快照（不被后续退款篡改）。
    const paybackAtFirstCovered = view.payback.firstCoveredAt
      ? paybackSnapshotAtFirstCovered(lifetime, period.timeZone)
      : null;

    const missingEvidence = [...cumulativeGaps].sort();
    for (const code of missingEvidence) allMissing.add(code);

    memberItems.push({
      compositionCashEntries: evalRes.compositionCashEntries,
      hasUnverifiedCashAttribution: evalRes.hasUnverifiedCashAttribution || evalRes.window.unassignedCount > 0,
      lifetimeTaxMap,
      windowTaxMap: evalRes.windowByTaxBasis,
      item: {
        kind: member.source.kind,
        id: member.source.id,
        label: member.source.label,
        unit: member.source.unit,
        quantity: member.quantity,
        sourceQuantity: member.source.quantity,
        fullMemberIncluded,
        hadHistoricalPartialQuantity,
        currency: view.currency,
        taxBases: [...taxBaseSet].sort(),
        changedAfterCutoff: changedAfter,
        memberExitedAt: view.exitedAt,
        lotRestructuredAt: basis.facts.restructuredAt,
        hasPreCompositionCapital,
        hasPreCompositionRent,
        hasPreCompositionCash,
        hasPostExitIndependentCash: evalRes.hasPostExitIndependentCash,
        capitalConfirmed,
        capitalPaid,
        capitalOutstanding,
        capitalPaymentStatus,
        lifetimeRent,
        lifetimeRentReduction,
        lifetimeReceived,
        lifetimeRefunded,
        lifetimeVoided,
        lifetimeMaintenanceExpense,
        lifetimeOtherExpense,
        lifetimeMaintenancePaid,
        lifetimeOtherExpensePaid,
        lifetimeDepreciation,
        lifetimeImpairment,
        lifetimeContribution,
        lifetimeAfterDepreciation,
        lifetimeNetOperatingCash,
        disposalSaleAmount,
        disposalNetReceived,
        disposalRefunded,
        disposalOutstanding,
        bookValueRemaining,
        bookValueDisposed,
        compositionWindow: evalRes.window,
        payback: view.payback,
        paybackAtFirstCovered,
        missingEvidence,
      },
    });
  }

  // 统计历史上曾属于本组合、但在当前所选版本中已换出的成员（确保历史累计不凭空消失）。
  const exitedMemberMap = new Map<string, {
    kind: "asset" | "lot";
    id: string;
    label: string;
    unit: string;
    revisions: number[];
    firstJoinedAt: string;
    lastExitedAt: string | null;
  }>();
  for (const { event, idx } of nonCloseEventsUntilCutoff) {
    const { effectiveTo: revTo } = versionEnding(history, idx);
    for (const m of event.after.members) {
      const k = memberKey(m.source.kind, m.source.id);
      if (currentMemberKeys.has(k)) continue;
      const existing = exitedMemberMap.get(k);
      if (!existing) {
        exitedMemberMap.set(k, {
          kind: m.source.kind,
          id: m.source.id,
          label: m.source.label,
          unit: m.source.unit,
          revisions: [event.after.revision],
          firstJoinedAt: event.after.effectiveFrom,
          lastExitedAt: revTo,
        });
      } else {
        existing.revisions.push(event.after.revision);
        existing.lastExitedAt = revTo;
      }
    }
  }
  const exitedMembers: CompositionExitedMemberSummary[] = [];
  for (const [k, info] of exitedMemberMap) {
    const basis = basisByKey.get(k) ?? null;
    const view = viewsByKey.get(k) ?? null;
    if (!basis || !view) {
      exitedMembers.push({
        kind: info.kind,
        id: info.id,
        label: info.label,
        unit: info.unit,
        currency: null,
        activeRevisions: info.revisions,
        firstJoinedAt: info.firstJoinedAt,
        lastExitedAt: info.lastExitedAt,
        compositionWindow: emptyWindowSummary(),
        missingEvidence: ["currency_missing"],
      });
      continue;
    }
    const paymentGaps = new Set<string>();
    const payments = basis.facts.inheritedPayments.concat(basis.events.flatMap(row => paymentOf(row) ?? []));
    const lifetime = [
      ...operatingEntries(basis.facts, period.observedAt),
      ...paymentEntries(basis.facts.costs.map(row => ({ ...row })), payments, period.timeZone, paymentGaps, cutoff),
    ].filter(row => Date.parse(row.occurredAt) <= cutoff);
    const segments = collectMemberCompositionSegments(history, info.kind, info.id, view, cutoff);
    const hasDep = basis.access.depreciation && view.depreciation !== null;
    const evalRes = evaluateMemberAttributions(
      { kind: info.kind, id: info.id, label: info.label },
      segments,
      lifetime,
      view,
      basis,
      hasDep,
      rentIndex.forMemberAll(info.kind, info.id),
      rentIndex,
      compositionTargetKeys,
      cutoff,
      true,
    );
    allAttributions.push(...evalRes.attributions);
    exitedMembers.push({
      kind: info.kind,
      id: info.id,
      label: info.label,
      unit: info.unit,
      currency: view.currency,
      activeRevisions: info.revisions,
      firstJoinedAt: info.firstJoinedAt,
      lastExitedAt: info.lastExitedAt,
      compositionWindow: evalRes.window,
      missingEvidence: [...paymentGaps, ...view.current.gaps].sort(),
    });
  }

  // 构建截至所选期末的跨版本并列经营观察（仅展示原事实，严禁推断换件新增利润）。
  const versionTransitions: CompositionVersionTransitionSummary[] = nonCloseEventsUntilCutoff.map(({ event, idx }) => {
    const ver = event.after;
    const { effectiveTo: verTo, endedBy: verEndedBy } = versionEnding(history, idx);
    const bucket = new Map<string, {
      currency: string;
      taxBasis: CompositionTaxBasis;
      rents: number[];
      maint: number[];
      otherExp: number[];
      cash: number[];
    }>();
    let unassignedCount = 0;
    const verGaps = new Set<string>();
    for (const row of allAttributions) {
      if (row.compositionRevision !== ver.revision) continue;
      if (row.verdict === "unassigned") {
        unassignedCount += 1;
        if (row.reason) verGaps.add(row.reason);
        continue;
      }
      if (row.verdict !== "attributed" || !row.currency) continue;
      const bKey = `${row.currency}/${row.taxBasis}`;
      let b = bucket.get(bKey);
      if (!b) {
        b = { currency: row.currency, taxBasis: row.taxBasis, rents: [], maint: [], otherExp: [], cash: [] };
        bucket.set(bKey, b);
      }
      if (row.metric === "rent") b.rents.push(row.originalAmount);
      else if (row.metric === "expense" && row.sourceType === "work_order") b.maint.push(row.originalAmount);
      else if (row.metric === "expense") b.otherExp.push(row.originalAmount);
      else if (row.metric === "received") b.cash.push(row.originalAmount);
      else if (["refunded", "voided", "expensePaid"].includes(row.metric)) b.cash.push(-row.originalAmount);
    }
    const currencies = [...bucket.values()]
      .sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis))
      .map(b => {
        const rent = sumNumbers(b.rents);
        const maintenanceExpense = sumNumbers(b.maint);
        const otherExpense = sumNumbers(b.otherExp);
        const totalExp = maintenanceExpense === null && otherExpense === null
          ? null
          : sumMoney([maintenanceExpense ?? 0, otherExpense ?? 0]);
        return {
          currency: b.currency,
          taxBasis: b.taxBasis,
          rent,
          maintenanceExpense,
          otherExpense,
          contribution: rent === null && totalExp === null ? null : sumMoney([rent ?? 0, -(totalExp ?? 0)]),
          netOperatingCash: sumNumbers(b.cash),
        };
      });
    return {
      revision: ver.revision,
      label: ver.label,
      effectiveFrom: ver.effectiveFrom,
      effectiveTo: verTo,
      endedBy: verEndedBy,
      memberCount: ver.members.length,
      changes: diffCompositionMembers(event.before, ver),
      currencies,
      unassignedCount,
      gaps: [...verGaps].sort(),
    };
  });

  const currencies = [...new Set(memberItems.map(m => m.item.currency).filter((c): c is string => c !== null))].sort();
  const missingCurrencyIds = memberItems
    .filter(m => m.item.currency === null)
    .map(m => memberKey(m.item.kind, m.item.id));
  const sumField = (items: CompositionMemberInvestment[], pick: (m: CompositionMemberInvestment) => number | null) => {
    const values = items.map(pick).filter((v): v is number => v !== null);
    return values.length ? sumMoney(values) : null;
  };
  const coverageOf = <T,>(items: readonly T[], pick: (m: T) => number | null): CompositionMetricCoverage => ({
    knownCount: items.filter(m => pick(m) !== null).length,
    totalCount: items.length,
  });

  const groups: CompositionInvestmentGroup[] = currencies.map(currency => {
    const inCurrency = memberItems.filter(m => m.item.currency === currency);
    const included = inCurrency.filter(m => m.item.fullMemberIncluded);
    const includedItems = included.map(m => m.item);
    const excludedMemberIds = [
      ...inCurrency.filter(m => !m.item.fullMemberIncluded).map(m => memberKey(m.item.kind, m.item.id)),
      ...missingCurrencyIds,
    ];
    const taxBases = [...new Set(includedItems.flatMap(m => m.taxBases))].sort();
    const hasMixedTaxBasis = taxBases.length > 1;

    // 按实际税口径分别统计经营结果与覆盖度，避免混合税口径在缺少换算依据时合并为完整利润。
    const taxBasisBreakdown: CompositionInvestmentTaxBasisRow[] = taxBases.map(tb => {
      const capVals: number[] = [];
      const lRentVals: number[] = [];
      const lExpVals: number[] = [];
      const wRentVals: number[] = [];
      const wExpVals: number[] = [];
      let capKnown = 0, lRentKnown = 0, lExpKnown = 0, wRentKnown = 0, wExpKnown = 0;
      for (const m of included) {
        const lt = m.lifetimeTaxMap.get(tb);
        if (lt?.capital.length) { capKnown++; capVals.push(...lt.capital); }
        if (lt?.rents.length) { lRentKnown++; lRentVals.push(...lt.rents); }
        if (lt?.expenses.length) { lExpKnown++; lExpVals.push(...lt.expenses); }
        const wt = m.windowTaxMap.get(tb);
        if (wt?.rents.length) { wRentKnown++; wRentVals.push(...wt.rents); }
        if (wt?.expenses.length) { wExpKnown++; wExpVals.push(...wt.expenses); }
      }
      const lRent = sumNumbers(lRentVals);
      const lExp = sumNumbers(lExpVals);
      const wRent = sumNumbers(wRentVals);
      const wExp = sumNumbers(wExpVals);
      return {
        taxBasis: tb,
        includedMemberCount: included.length,
        capitalConfirmed: sumNumbers(capVals),
        lifetimeRent: lRent,
        lifetimeExpense: lExp,
        lifetimeContribution: lRent === null && lExp === null ? null : sumMoney([lRent ?? 0, -(lExp ?? 0)]),
        compositionWindowRent: wRent,
        compositionWindowExpense: wExp,
        compositionWindowContribution: wRent === null && wExp === null ? null : sumMoney([wRent ?? 0, -(wExp ?? 0)]),
        coverage: {
          capitalConfirmed: { knownCount: capKnown, totalCount: included.length },
          lifetimeRent: { knownCount: lRentKnown, totalCount: included.length },
          lifetimeExpense: { knownCount: lExpKnown, totalCount: included.length },
          compositionWindowRent: { knownCount: wRentKnown, totalCount: included.length },
          compositionWindowExpense: { knownCount: wExpKnown, totalCount: included.length },
        },
      };
    });

    const restrictions: string[] = [];
    if (hasMemberStructureChanges) restrictions.push("has_member_structure_changes");
    if (missingCurrencyIds.length > 0) restrictions.push("currency_missing");
    if (currencies.length > 1) restrictions.push("multi_currency");
    if (memberItems.some(m => !m.item.fullMemberIncluded || m.item.hadHistoricalPartialQuantity)) {
      restrictions.push("partial_member_excluded");
    }
    if (memberItems.some(m => m.item.hasPreCompositionCapital)) restrictions.push("pre_composition_capital_unattributed");
    if (memberItems.some(m => m.item.hasPreCompositionCash || m.item.hasPreCompositionRent)) {
      restrictions.push("pre_composition_operating_cash");
    }
    if (memberItems.some(m => !m.item.payback || m.item.payback.status === "incomplete")) {
      restrictions.push("incomplete_member_evidence");
    }
    if (memberItems.some(m => m.hasUnverifiedCashAttribution)) {
      restrictions.push("composition_cash_attribution_incomplete");
    }

    // 关键修正：整套现金回本仅传入严格归属于本组合的 compositionCashEntries（隔离离组后与关闭后独立出租现金！）。
    let wholeCompositionPayback: AssetPayback | null = null;
    let wholePaybackAtFirstCovered: { date: string; investment: number; netReturned: number } | null = null;
    if (restrictions.length === 0 && included.length === memberItems.length && included.length > 0) {
      const combinedKitCash = included.flatMap(m => m.compositionCashEntries);
      const candidate = assetPayback(combinedKitCash, true, period.timeZone);
      if (candidate.firstCoveredAt !== null && candidate.firstCoveredAt < establishedDateKey) {
        restrictions.push("first_covered_before_composition");
      } else {
        wholeCompositionPayback = candidate;
        if (candidate.firstCoveredAt) {
          wholePaybackAtFirstCovered = paybackSnapshotAtFirstCovered(combinedKitCash, period.timeZone);
        }
      }
    }

    const allHaveRemainingBook = includedItems.length > 0 && includedItems.every(m => m.bookValueRemaining !== null);
    const allHaveDisposedBook = includedItems.length > 0 && includedItems.every(m => m.bookValueDisposed !== null);

    const metricCoverage = Object.fromEntries(
      COMPOSITION_INVESTMENT_COVERAGE_KEYS.map(field => [field, coverageOf(includedItems, m => m[field])]),
    ) as Record<CompositionInvestmentCoverageKey, CompositionMetricCoverage>;

    const windowItems = includedItems.map(m => m.compositionWindow);
    const windowCoverage = Object.fromEntries(
      COMPOSITION_WINDOW_COVERAGE_KEYS.map(field => [field, coverageOf(windowItems, w => w[field])]),
    ) as Record<CompositionWindowCoverageKey, CompositionMetricCoverage>;

    return {
      currency,
      taxBases,
      hasMixedTaxBasis,
      totalVersionMemberCount: version.members.length,
      includedMemberCount: includedItems.length,
      excludedMemberIds,
      metricCoverage,
      windowCoverage,
      taxBasisBreakdown,
      capitalConfirmed: sumField(includedItems, m => m.capitalConfirmed),
      capitalPaid: sumField(includedItems, m => m.capitalPaid),
      capitalOutstanding: sumField(includedItems, m => m.capitalOutstanding),
      lifetimeRent: sumField(includedItems, m => m.lifetimeRent),
      lifetimeRentReduction: sumField(includedItems, m => m.lifetimeRentReduction),
      lifetimeReceived: sumField(includedItems, m => m.lifetimeReceived),
      lifetimeRefunded: sumField(includedItems, m => m.lifetimeRefunded),
      lifetimeVoided: sumField(includedItems, m => m.lifetimeVoided),
      lifetimeMaintenanceExpense: sumField(includedItems, m => m.lifetimeMaintenanceExpense),
      lifetimeOtherExpense: sumField(includedItems, m => m.lifetimeOtherExpense),
      lifetimeMaintenancePaid: sumField(includedItems, m => m.lifetimeMaintenancePaid),
      lifetimeOtherExpensePaid: sumField(includedItems, m => m.lifetimeOtherExpensePaid),
      lifetimeDepreciation: sumField(includedItems, m => m.lifetimeDepreciation),
      lifetimeImpairment: sumField(includedItems, m => m.lifetimeImpairment),
      // 混合税口径在缺少正式换算依据时禁止合并为完整经营贡献，由 taxBasisBreakdown 分列呈现。
      lifetimeContribution: hasMixedTaxBasis ? null : sumField(includedItems, m => m.lifetimeContribution),
      lifetimeAfterDepreciation: hasMixedTaxBasis ? null : sumField(includedItems, m => m.lifetimeAfterDepreciation),
      lifetimeNetOperatingCash: sumField(includedItems, m => m.lifetimeNetOperatingCash),
      disposalSaleAmount: sumField(includedItems, m => m.disposalSaleAmount),
      disposalNetReceived: sumField(includedItems, m => m.disposalNetReceived),
      disposalRefunded: sumField(includedItems, m => m.disposalRefunded),
      disposalOutstanding: sumField(includedItems, m => m.disposalOutstanding),
      bookValueRemaining: allHaveRemainingBook ? sumField(includedItems, m => m.bookValueRemaining) : null,
      bookValueDisposed: allHaveDisposedBook ? sumField(includedItems, m => m.bookValueDisposed) : null,
      compositionWindowTotals: summarizeWindowTotals(windowItems, hasMixedTaxBasis),
      wholeCompositionPayback,
      wholePaybackAtFirstCovered,
      wholePaybackRestrictionReasons: restrictions,
    };
  });

  allAttributions.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || a.id.localeCompare(b.id));

  return {
    investment: {
      asOf,
      compositionEstablishedAt,
      snapshotMode: "current_recomputed_as_of",
      independentFromClosedSnapshot: queryBasis === "closed" || queryBasis === "adjusted",
      hasMemberStructureChanges,
      hasMemberRevisions: hasMemberStructureChanges,
      hasPostPeriodSourceChanges,
      members: memberItems.map(m => m.item),
      exitedMembers,
      versionTransitions,
      groups,
      missingEvidence: [...allMissing].sort(),
    },
    attributions: allAttributions,
  };
}

/**
 * 投影真实历史经营事件履历：
 * - 严格隔离历史业务事件与当前分析观察（不把待调观察伪装成已办历史事件）；
 * - 原件无独立登记时间时 recordedAt 保留 null；首次回本仅有日期时 occurredAt 保留 null 并使用当时真实快照金额；
 * - 历史快照缺口按当前主体 depreciation 权限投影，绝不借事件泄露不可见信息。
 */
function buildCompositionEvents(
  history: FixedCompositionEvent[],
  version: FixedComposition,
  members: CompositionAccountingMember[],
  investment: CompositionInvestmentSummary,
  period: Period,
  basisByKey: ReadonlyMap<string, CompositionMemberBasis | null>,
): CompositionOperatingEvent[] {
  const events: CompositionOperatingEvent[] = [];
  const seen = new Set<string>();
  const zone = period.timeZone;
  const cutoffMs = Math.min(Date.parse(period.endAt) - 1, Date.parse(period.observedAt));

  const push = (ev: CompositionOperatingEvent) => {
    if (seen.has(ev.id)) return;
    seen.add(ev.id);
    events.push(ev);
  };

  // 1. 组合结构里程碑（仅纳入截至所选期末之前已发生的版本；重组事件展开真实换入/换出/数量变化）。
  for (const h of history) {
    const occurredAt = h.action === "close" ? h.after.recordedAt : h.after.effectiveFrom;
    if (Date.parse(occurredAt) > cutoffMs) continue;
    const recordedAt = h.after.recordedAt;
    const category =
      h.action === "register" ? "composition_registered"
        : h.action === "close" ? "composition_closed"
          : "composition_revised";
    const memberChanges = h.action === "revise" ? diffCompositionMembers(h.before, h.after) : undefined;
    const actualSwaps = memberChanges?.filter(c => c.change !== "retained") ?? [];
    const detailCode = h.action === "revise" && actualSwaps.length === 0 ? "metadata_revised" : h.action;
    push({
      id: `comp:${h.after.id}:r${h.after.revision}`,
      category,
      scope: "composition_structure",
      occurredAt,
      occurredDate: businessDateKey(occurredAt, zone),
      recordedAt,
      month: assetMonth(occurredAt, zone),
      recordedMonth: assetMonth(recordedAt, zone),
      revision: h.after.revision,
      memberKind: null,
      memberId: null,
      memberLabel: null,
      amount: null,
      currency: null,
      taxBasis: null,
      sourceType: "composition",
      sourceId: h.after.id,
      sourceRevision: String(h.after.revision),
      evidenceStatus: "verified",
      evidenceGaps: [],
      detailCode,
      memberChanges,
    });
  }

  // 2. 当月组合有效期间的已归属与待归属原笔事件。
  for (const m of members) {
    const mKey = memberKey(m.source.kind, m.source.id);
    const addEntryEvent = (
      entry: CompositionAccountingEntry,
      status: "verified" | "unassigned",
      reason?: CompositionAccountingGap,
    ) => {
      let category: CompositionOperatingEvent["category"];
      let detailCode: string = entry.metric;
      if (entry.metric === "rent") {
        category = "rent_recognized";
        if (entry.key.startsWith('["reduction",')) detailCode = "rent_reduction";
      } else if (entry.metric === "received" || entry.metric === "refunded" || entry.metric === "voided") {
        category = "cash_movement";
      } else if (entry.metric === "depreciation" || entry.metric === "impairment") {
        category = "depreciation_impairment";
      } else if (entry.metric === "disposal") {
        category = "disposal";
        detailCode = entry.amount < 0 ? "disposal_refunded" : "disposal_received";
      } else if (entry.source === "work_order") {
        category = "maintenance_expense";
      } else {
        category = "other_expense";
      }
      push({
        id: `entry:${status}:${entryFactKey(m.source.kind, m.source.id, entry)}`,
        category,
        scope: "composition_period",
        occurredAt: entry.occurredAt,
        occurredDate: businessDateKey(entry.occurredAt, zone),
        recordedAt: entry.recordedAt,
        month: entry.month,
        recordedMonth: entry.recordedMonth,
        revision: version.revision,
        memberKind: m.source.kind,
        memberId: m.source.id,
        memberLabel: m.source.label,
        amount: entry.amount,
        currency: m.currency ?? null,
        taxBasis: entry.taxBasis,
        sourceType: entry.source,
        sourceId: entry.sourceId,
        sourceRevision: entry.revision,
        evidenceStatus: status,
        evidenceGaps: reason ? [reason] : [],
        detailCode,
      });
    };

    for (const entry of m.entries) addEntryEvent(entry, "verified");
    for (const item of m.unassigned) addEntryEvent(item.entry, "unassigned", item.reason);

    // 3. 成员生命周期真实历史里程碑（启用保留真实发生时间且 recordedAt=null；处置拆分为交接/实收/退款；关期快照缺口按权限投影）。
    const basis = basisByKey.get(mKey);
    if (basis) {
      if (basis.facts.activatedAt && Date.parse(basis.facts.activatedAt) <= cutoffMs) {
        const at = basis.facts.activatedAt;
        push({
          id: `life:act:${mKey}:${at}`,
          category: "member_lifecycle",
          scope: "member_lifecycle",
          occurredAt: at,
          occurredDate: businessDateKey(at, zone),
          // 启用字段本身无独立登记时刻，保留 null，绝不拿发生时间冒充登记时间。
          recordedAt: null,
          month: assetMonth(at, zone),
          recordedMonth: null,
          revision: null,
          memberKind: m.source.kind,
          memberId: m.source.id,
          memberLabel: m.source.label,
          amount: null,
          currency: basis.facts.currency,
          taxBasis: null,
          sourceType: "profile",
          sourceId: m.source.id,
          sourceRevision: String(m.source.revision),
          evidenceStatus: "verified",
          evidenceGaps: [],
          detailCode: "activated",
        });
      }
      for (const cost of basis.facts.costs) {
        if (cost.classification !== "capital" || Date.parse(cost.serviceFrom) > cutoffMs) continue;
        push({
          id: `life:cap:${mKey}:${cost.kind}:${cost.id}:r${cost.revision}`,
          category: "member_lifecycle",
          scope: "member_lifecycle",
          occurredAt: cost.serviceFrom,
          occurredDate: businessDateKey(cost.serviceFrom, zone),
          recordedAt: cost.recordedAt,
          month: assetMonth(cost.serviceFrom, zone),
          recordedMonth: assetMonth(cost.recordedAt, zone),
          revision: null,
          memberKind: m.source.kind,
          memberId: m.source.id,
          memberLabel: m.source.label,
          amount: cost.amount,
          currency: basis.facts.currency,
          taxBasis: cost.taxBasis,
          sourceType: cost.kind,
          sourceId: cost.id,
          sourceRevision: String(cost.revision),
          evidenceStatus: "verified",
          evidenceGaps: [],
          detailCode: "capital_confirmed",
        });
      }
      for (const handover of basis.facts.handovers) {
        if (Date.parse(handover.handedOverAt) > cutoffMs) continue;
        // 处置交接与处置应收单列
        push({
          id: `life:exit:${mKey}:${handover.exitId}:r${handover.revision}`,
          category: "disposal",
          scope: "member_lifecycle",
          occurredAt: handover.handedOverAt,
          occurredDate: businessDateKey(handover.handedOverAt, zone),
          recordedAt: handover.recordedAt,
          month: assetMonth(handover.handedOverAt, zone),
          recordedMonth: assetMonth(handover.recordedAt, zone),
          revision: null,
          memberKind: m.source.kind,
          memberId: m.source.id,
          memberLabel: m.source.label,
          amount: handover.sale?.amount ?? null,
          currency: basis.facts.currency,
          taxBasis: handover.sale?.taxBasis ?? "unspecified",
          sourceType: "disposal",
          sourceId: handover.exitId,
          sourceRevision: String(handover.revision),
          evidenceStatus: "verified",
          evidenceGaps: [],
          detailCode: handover.sale ? "disposal_handover_receivable" : `exit_${handover.type}`,
        });
        // 处置实际收款与退款分别按真实收付时间单列
        for (const p of handover.payments) {
          if (Date.parse(p.occurredAt) > cutoffMs) continue;
          push({
            id: `life:exit-cash:${mKey}:${handover.exitId}:${p.key}`,
            category: "disposal",
            scope: "member_lifecycle",
            occurredAt: p.occurredAt,
            occurredDate: businessDateKey(p.occurredAt, zone),
            recordedAt: p.recordedAt,
            month: p.month,
            recordedMonth: p.recordedMonth,
            revision: null,
            memberKind: m.source.kind,
            memberId: m.source.id,
            memberLabel: m.source.label,
            amount: p.amount,
            currency: basis.facts.currency,
            taxBasis: handover.sale?.taxBasis ?? "unspecified",
            sourceType: "disposal",
            sourceId: handover.exitId,
            sourceRevision: p.revision,
            evidenceStatus: "verified",
            evidenceGaps: [],
            detailCode: p.amount < 0 ? "disposal_refunded" : "disposal_received",
          });
        }
      }
      for (const pe of basis.events) {
        if (pe.input.action !== "close" && pe.input.action !== "adjust") continue;
        // 沿原 snapshotOf 权限边界投影缺口，缺少折旧权时绝不通过历史快照泄露折旧缺口。
        const projectedGaps = basis.access.depreciation
          ? [...(pe.snapshot?.gaps ?? [])]
          : (pe.snapshot?.gaps ?? []).filter(code => !code.startsWith("depreciation_"));
        push({
          id: `pe:${mKey}:${pe.id}`,
          category: "period_close_adjustment",
          scope: "member_lifecycle",
          occurredAt: pe.recordedAt,
          occurredDate: businessDateKey(pe.recordedAt, zone),
          recordedAt: pe.recordedAt,
          month: pe.input.month,
          recordedMonth: assetMonth(pe.recordedAt, zone),
          revision: null,
          memberKind: m.source.kind,
          memberId: m.source.id,
          memberLabel: m.source.label,
          amount: null,
          currency: pe.currency,
          taxBasis: null,
          sourceType: "period_event",
          sourceId: pe.id,
          sourceRevision: String(pe.revision),
          evidenceStatus: projectedGaps.length ? "incomplete" : "verified",
          evidenceGaps: projectedGaps,
          detailCode: pe.input.action === "close" ? "period_closed" : "period_adjusted",
        });
      }
    }
  }

  // 4. 有充分依据的首次现金覆盖（使用当日历史真实金额，occurredAt 保留 null 不虚构时刻，recordedAt 保留 null）。
  for (const inv of investment.members) {
    if (!inv.paybackAtFirstCovered) continue;
    push({
      id: `payback:first:${inv.kind}:${inv.id}:${inv.paybackAtFirstCovered.date}`,
      category: "payback_milestone",
      scope: "member_lifecycle",
      occurredAt: null,
      occurredDate: inv.paybackAtFirstCovered.date,
      recordedAt: null,
      month: inv.paybackAtFirstCovered.date.slice(0, 7),
      recordedMonth: null,
      revision: null,
      memberKind: inv.kind,
      memberId: inv.id,
      memberLabel: inv.label,
      amount: inv.paybackAtFirstCovered.netReturned,
      currency: inv.currency,
      taxBasis: null,
      sourceType: "profile",
      sourceId: inv.id,
      sourceRevision: null,
      evidenceStatus: "verified",
      evidenceGaps: [],
      detailCode: "covered",
    });
  }

  return events.sort((a, b) => {
    const aKey = a.occurredAt ?? `${a.occurredDate}T23:59:59.999Z`;
    const bKey = b.occurredAt ?? `${b.occurredDate}T23:59:59.999Z`;
    return bKey.localeCompare(aKey) || (b.recordedAt ?? "").localeCompare(a.recordedAt ?? "") || a.id.localeCompare(b.id);
  });
}

function projectMemberPeriod(
  basis: CompositionMemberBasis | null | undefined,
  month: string,
  observedAt: string,
  queryBasis: Query["basis"],
): ProjectedMemberPeriod | null {
  if (!basis) return null;
  return projectStatement(
    basis.scope,
    basis.facts,
    basis.events,
    month,
    observedAt,
    basis.access,
    queryBasis === "recorded" ? "recorded" : "service",
  );
}

export async function readCompositionAccounting(
  tx: RentalCoreFactTransaction,
  identity: Partial<RequestIdentity> | undefined,
  history: FixedCompositionEvent[],
  query: Query,
  loadBasis: CompositionBasisLoader,
  exportOptions?: CompositionExportOptions,
): Promise<CompositionAccountingView> {
  const index = query.revision - 1;
  const event = history[index];
  if (!event || event.action === "close") throw new BadRequestException("请选择登记或重组产生的成员版本");
  const version = event.after;
  const { tenantId, workspaceId } = version;

  const nonCloseEvents = history
    .map((item, idx) => ({ event: item, index: idx }))
    .filter(({ event: item }) => item.action !== "close");

  const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
    FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
  const timeZone = settings[0]?.zone;
  if (settings.length !== 1 || !timeZone || !isValidTimeZone(timeZone)) {
    throw new ConflictException("经营核算需要明确有效的营业时区");
  }

  const verifiedAt = new Date().toISOString();
  const verifiedMs = Date.parse(verifiedAt);
  exportOptions?.onVerifiedAt?.(verifiedAt);

  let effectiveObservedAt = verifiedAt;
  let effectiveObservedMs = verifiedMs;
  if (exportOptions?.exporting) {
    if (!exportOptions.previewObservedAt) {
      throw new ConflictException("导出缺少原预览观察时点，无法核实与原预览同版，请重新预览后再导出");
    }
    const previewAtMs = Date.parse(exportOptions.previewObservedAt);
    if (!Number.isFinite(previewAtMs) || previewAtMs > verifiedMs) {
      throw new BadRequestException("原预览观察时点无效或晚于当前复核时点");
    }
    if (history.some(item => Date.parse(item.after.recordedAt) > previewAtMs)) {
      throw new ConflictException("固定组合版本在预览之后已发生变更，请重新核对后再导出");
    }
    effectiveObservedAt = exportOptions.previewObservedAt;
    effectiveObservedMs = previewAtMs;
  }

  const period: Period = {
    timeZone,
    startAt: periodInstant(query.month, timeZone),
    endAt: periodInstant(addAccountingMonths(query.month, 1), timeZone),
    observedAt: effectiveObservedAt,
  };
  const periodStart = Date.parse(period.startAt);
  const periodEnd = Date.parse(period.endAt);
  const liveCutoffIso = new Date(Math.min(periodEnd - 1, verifiedMs)).toISOString();
  const historicalCutoff = new Date(Math.min(periodEnd - 1, effectiveObservedMs)).toISOString();
  const historicalCutoffMs = Date.parse(historicalCutoff);

  const priorCandidateEvents = query.basis === "recorded"
    ? nonCloseEvents.filter(({ event: item, index: idx }) => {
        if (item.after.revision === version.revision) return false;
        const { effectiveTo } = versionEnding(history, idx);
        const startsBeforeMonthEnd = Date.parse(item.after.effectiveFrom) < periodEnd;
        const endsBeforeMonthStart = effectiveTo !== null && Date.parse(effectiveTo) <= periodStart;
        return startsBeforeMonthEnd && endsBeforeMonthStart;
      })
    : [];

  // 收集当前版成员、截至历史期末的历史已换出成员及登记月先期候选成员，一次批读零重复查库。
  const targetMap = new Map<string, AssetPeriodTarget>();
  for (const member of version.members) {
    targetMap.set(memberKey(member.source.kind, member.source.id), { kind: member.source.kind, id: member.source.id });
  }
  for (const { event: prior } of nonCloseEvents) {
    if (Date.parse(prior.after.effectiveFrom) > historicalCutoffMs) continue;
    for (const member of prior.after.members) {
      targetMap.set(memberKey(member.source.kind, member.source.id), { kind: member.source.kind, id: member.source.id });
    }
  }
  for (const { event: prior } of priorCandidateEvents) {
    for (const member of prior.after.members) {
      targetMap.set(memberKey(member.source.kind, member.source.id), { kind: member.source.kind, id: member.source.id });
    }
  }

  let canExport = true;
  const accessFlags: Record<string, { exportable: boolean; depreciation: boolean }> = {};
  for (const kind of [...new Set([...targetMap.values()].map(t => t.kind))].sort()) {
    const auth = periodAuthority(identity, tenantId, workspaceId, { kind });
    if (!auth.access.exportable) canExport = false;
    accessFlags[kind] = { exportable: auth.access.exportable, depreciation: auth.access.depreciation };
  }
  if (exportOptions?.exporting && !canExport) {
    throw new ForbiddenException("当前身份缺少固定组合经营导出权限");
  }

  // 扩展批量交接读取窗以覆盖当前组合版本及跨月订单历史（最长向前追溯 24 个营业月），
  // 同一事务一次批读，避免拿单月交接错误推断订单此前从未共持或重复计入“本月首次共持”。
  const maxLookbackStartMs = Date.parse(periodInstant(addAccountingMonths(query.month, -23), timeZone));
  const earliestHistoryStartMs = nonCloseEvents.length
    ? Date.parse(nonCloseEvents[0].event.after.effectiveFrom)
    : periodStart;
  const versionStartForHandoverMs = Date.parse(version.effectiveFrom);
  const handoverStartMs = Math.min(
    periodStart,
    Math.max(maxLookbackStartMs, Math.min(earliestHistoryStartMs, versionStartForHandoverMs)),
  );
  const liveHandoverEndMs = Math.min(periodEnd, verifiedMs);
  const liveHandoverWindow: AssetUtilizationWindow | undefined =
    periodStart < liveHandoverEndMs && handoverStartMs < liveHandoverEndMs
      ? {
          startAt: new Date(handoverStartMs).toISOString(),
          endAt: new Date(liveHandoverEndMs).toISOString(),
          asOf: verifiedAt,
        }
      : undefined;

  const { basisByKey, orders, handoversByKey, handoverStatus } = await loadBasis(
    [...targetMap.values()],
    liveCutoffIso,
    liveHandoverWindow,
  );
  const effectiveHandoverEndMs = Math.min(periodEnd, effectiveObservedMs);
  const effectiveHandoverWindow: AssetUtilizationWindow | null =
    periodStart < effectiveHandoverEndMs && handoverStartMs < effectiveHandoverEndMs
      ? {
          startAt: new Date(handoverStartMs).toISOString(),
          endAt: new Date(effectiveHandoverEndMs).toISOString(),
          asOf: effectiveObservedAt,
        }
      : null;
  const effectiveHandoverStatus: CompositionHandoverLoadStatus = effectiveHandoverWindow ? handoverStatus : "future_window";

  // 导出前严格核验 (previewObservedAt, verifiedAt] 期间原经营来源与原出租交接均零变更；
  // 确认零变更后再按 previewObservedAt 重放完整投影，确保进行中租期的共同持有时长与金额逐位一致。
  if (exportOptions?.exporting) {
    for (const basisObj of basisByKey.values()) {
      if (basisObj && basisObj.changedAfter(effectiveObservedAt)) {
        throw new ConflictException("原经营来源在预览之后已发生变更，请重新核对后再导出");
      }
    }
    if (hasHandoverChangedAfter(handoversByKey, effectiveObservedMs)) {
      throw new ConflictException("原出租交接在预览之后已发生变更，请重新核对后再导出");
    }
  }
  const rentIndex = new RentIntervalIndex(orders);
  const projectedCache = new Map<string, ProjectedMemberPeriod | null>();
  const projectedOf = (kind: "asset" | "lot", id: string) => {
    const key = memberKey(kind, id);
    if (!projectedCache.has(key)) {
      projectedCache.set(key, projectMemberPeriod(basisByKey.get(key), query.month, period.observedAt, query.basis));
    }
    return projectedCache.get(key)!;
  };

  const { effectiveTo, endedBy } = versionEnding(history, index);
  const closedAt = history.at(-1)?.action === "close" ? history.at(-1)!.after.recordedAt : null;
  const closedAtMs = closedAt ? Date.parse(closedAt) : null;
  const members: CompositionAccountingMember[] = [];
  const memberViews = new Map<string, AssetPeriodView | null>();
  const unassignedMap = new Map<string, UnassignedRecord>();
  const memberSourceTokens: string[] = [];

  for (const [k, target] of [...targetMap.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const p = projectedOf(target.kind, target.id);
    memberViews.set(k, p?.view ?? null);
    // 纳入全部相关历史成员（含已换出成员与旧版补登候选）的来源版本指纹，确保已换出成员补登或冲回必触发指纹更新。
    memberSourceTokens.push(p?.view.previewToken ?? `missing:${k}`);
  }

  for (const member of version.members) {
    const { kind, id } = member.source;
    const key = memberKey(kind, id);
    const basisObj = basisByKey.get(key) ?? null;
    const projected = projectedOf(kind, id);
    const evaluated = memberPeriod(
      member,
      history,
      index,
      effectiveTo,
      projected,
      basisObj,
      basisObj ? basisObj.changedAfter(historicalCutoff) : false,
      query,
      period,
      rentIndex.forMemberMonth(kind, id, query.month, query.basis),
    );
    members.push(evaluated);
    for (const item of evaluated.unassigned) {
      recordUnassigned(unassignedMap, {
        memberKind: kind,
        memberId: id,
        currency: evaluated.currency ?? null,
        entry: item.entry,
        reason: item.reason,
      });
    }
  }

  const retrospectiveRevisions = new Set<number>();
  for (const { event: prior, index: idx } of priorCandidateEvents) {
    const { effectiveTo: priorTo } = versionEnding(history, idx);
    for (const member of prior.after.members) {
      const { kind, id } = member.source;
      const basisObj = basisByKey.get(memberKey(kind, id)) ?? null;
      const evaluated = memberPeriod(
        member,
        history,
        idx,
        priorTo,
        projectedOf(kind, id),
        basisObj,
        basisObj ? basisObj.changedAfter(historicalCutoff) : false,
        query,
        period,
        rentIndex.forMemberMonth(kind, id, query.month, query.basis),
      );
      if (evaluated.entries.length > 0 || evaluated.unassigned.length > 0) {
        retrospectiveRevisions.add(prior.after.revision);
        break;
      }
    }
  }

  const memberChanges = diffCompositionMembers(event.before, version);
  const versionsInMonth = buildMonthVersions(history, period, version.revision, retrospectiveRevisions);
  const groups = compositionGroups(members);
  const unassignedSummary = summarizeUnassigned(unassignedMap.values());
  const { investment, attributions } = buildCompositionInvestmentAndAttributions(
    history,
    version,
    effectiveTo,
    query.basis,
    period,
    basisByKey,
    memberViews,
    rentIndex,
    historicalCutoff,
  );
  const fulfillment = buildCompositionFulfillment({
    history,
    version,
    effectiveTo,
    members,
    orders,
    handoversByKey,
    handoverStatus: effectiveHandoverStatus,
    handoverWindow: effectiveHandoverWindow,
    month: query.month,
    basis: query.basis,
    period,
    historicalCutoffMs,
    closedAtMs,
    attributions,
  });
  const events = buildCompositionEvents(history, version, members, investment, period, basisByKey);
  const allGaps = [...new Set(members.flatMap(member => member.gaps))].sort();

  // 将 previewObservedAt 与 DEV-2 AccountingRentalHandovers.factsVersion 可信绑定入 previewToken；
  // 导出在确认 (T1, T2] 零变更后按 T1 重放并复核 previewToken，确保客户端无法篡改时间且进行中数值逐位一致。
  const previewToken = buildStableAccountingPreviewToken({
    tenantId,
    workspaceId,
    id: version.id,
    revision: version.revision,
    headRevision: history.length,
    month: query.month,
    basis: query.basis,
    timeZone,
    previewObservedAt: period.observedAt,
    accessFlags,
    handoverStatus: effectiveHandoverStatus,
    handoversByKey,
    memberSourceTokens,
    retrospectiveRevisions: [...retrospectiveRevisions].sort((a, b) => a - b),
    groups,
    unassignedSummary,
    investment,
    attributions,
    fulfillment,
    events,
    gaps: allGaps,
  });
  if (exportOptions?.exporting) {
    if (!exportOptions.previewToken || exportOptions.previewToken !== previewToken) {
      throw new ConflictException("固定组合经营预览或原来源已变化，请重新核对后再导出");
    }
  }

  return {
    id: version.id,
    revision: version.revision,
    headRevision: history.length,
    label: version.label,
    effectiveFrom: version.effectiveFrom,
    effectiveTo,
    endedBy,
    closedAt,
    recordedAt: version.recordedAt,
    month: query.month,
    basis: query.basis,
    snapshotMode: snapshotModeOf(query.basis),
    ...period,
    previewToken,
    canExport,
    memberChanges,
    versionsInMonth,
    members,
    groups,
    unassignedSummary,
    investment,
    attributions,
    fulfillment,
    events,
    eventsRangeNote: "包含所选月份当版已归属/待归属经营分录，以及截至所选期末的组合结构、成员启用/取得/处置、关期调整与首次覆盖历史里程碑。",
    gaps: allGaps,
  };
}

/** 支持完整范围导出与服务端按当前业务页签筛选条件导出；各页签筛选严格隔离、零匹配返回空集不回退全量、并区分原预览时点/复核时点/导出时点。 */
export async function exportCompositionAccounting(
  tx: RentalCoreFactTransaction,
  identity: Partial<RequestIdentity> | undefined,
  history: FixedCompositionEvent[],
  query: ExportQuery,
  loadBasis: CompositionBasisLoader,
): Promise<CompositionAccountingExport> {
  const {
    previewToken,
    previewObservedAt,
    exportScope,
    activeSection,
    memberGap,
    eventScope,
    eventCategory,
    eventMember,
    eventMonth,
    eventMonthField,
    eventStatus,
    attrMember,
    attrVerdict,
    attrMetric,
    attrMonth,
    attrTiming,
    fulClass,
    ...readQuery
  } = query;
  const appliedFilters: CompositionAccountingExportFilters = {
    ...(activeSection ? { activeSection } : {}),
    ...(memberGap ? { memberGap } : {}),
    ...(eventScope ? { eventScope } : {}),
    ...(eventCategory ? { eventCategory } : {}),
    ...(eventMember ? { eventMember } : {}),
    ...(eventMonth ? { eventMonth } : {}),
    ...(eventMonthField ? { eventMonthField } : {}),
    ...(eventStatus ? { eventStatus } : {}),
    ...(attrMember ? { attrMember } : {}),
    ...(attrVerdict ? { attrVerdict } : {}),
    ...(attrMetric ? { attrMetric } : {}),
    ...(attrMonth ? { attrMonth } : {}),
    ...(attrTiming ? { attrTiming } : {}),
    ...(fulClass ? { fulClass } : {}),
  };
  if (exportScope === "filtered") {
    assertExportFilterSectionAlignment(activeSection, appliedFilters);
  }
  let verifiedAt = "";
  const fullView = await readCompositionAccounting(tx, identity, history, readQuery, loadBasis, {
    exporting: true,
    previewToken,
    previewObservedAt,
    onVerifiedAt: value => {
      verifiedAt = value;
    },
  });
  const resolvedPreviewObservedAt = fullView.observedAt;
  const resolvedVerifiedAt = verifiedAt || new Date().toISOString();

  if (exportScope !== "filtered") {
    return {
      exportKind: "composition_accounting",
      exportScope: "full",
      appliedFilters: {},
      previewObservedAt: resolvedPreviewObservedAt,
      verifiedAt: resolvedVerifiedAt,
      exportedAt: new Date().toISOString(),
      aggregationRule: "do_not_double_count_composition_and_members",
      traceOnlySections: ["memberBreakdown", "investment", "attributions", "fulfillment", "events", "unassignedEntries"],
      filteredSummaryGroups: null,
      filteredAttributionSummary: null,
      fullScopeReference: null,
      view: fullView,
    };
  }

  // 各页签筛选严格隔离；重算筛选后成员汇总、逐笔归属汇总与履约 memberBreakdown，零匹配严禁保留全量。
  const filteredMembers = filterMembersByGap(fullView.members, memberGap);

  const filteredEvents = fullView.events.filter(ev => {
    if (eventScope && ev.scope !== eventScope) return false;
    if (eventCategory && ev.category !== eventCategory) return false;
    if (eventMember) {
      const k = ev.memberKind && ev.memberId ? memberKey(ev.memberKind, ev.memberId) : "";
      if (k !== eventMember) return false;
    }
    if (eventMonth) {
      if (eventMonthField === "recorded") {
        if (ev.recordedMonth !== eventMonth) return false;
      } else if (eventMonthField === "occurred") {
        if (ev.month !== eventMonth) return false;
      } else if (ev.month !== eventMonth && ev.recordedMonth !== eventMonth) {
        return false;
      }
    }
    if (eventStatus && ev.evidenceStatus !== eventStatus) return false;
    return true;
  });

  const filteredAttributions = fullView.attributions.filter(row => {
    const k = memberKey(row.memberKind, row.memberId);
    if (attrMember && k !== attrMember) return false;
    if (attrVerdict && row.verdict !== attrVerdict) return false;
    if (attrMetric && row.metric !== attrMetric) return false;
    if (attrMonth && row.month !== attrMonth && row.recordedMonth !== attrMonth) return false;
    if (attrTiming && row.cashTimingRelation !== attrTiming) return false;
    return true;
  });

  const filteredFulfillment = projectFilteredFulfillment(fullView.fulfillment, fulClass);

  const filteredUnassignedMap = new Map<string, UnassignedRecord>();
  for (const m of filteredMembers) {
    for (const item of m.unassigned) {
      recordUnassigned(filteredUnassignedMap, {
        memberKind: m.source.kind,
        memberId: m.source.id,
        currency: m.currency ?? null,
        entry: item.entry,
        reason: item.reason,
      });
    }
  }
  const filteredSummaryGroups = compositionGroups(filteredMembers);
  const filteredGaps = [...new Set(filteredMembers.flatMap(m => m.gaps))].sort();
  const filteredAttributionSummary = {
    totalCount: filteredAttributions.length,
    attributedCount: filteredAttributions.filter(r => r.verdict === "attributed").length,
    unassignedCount: filteredAttributions.filter(r => r.verdict === "unassigned").length,
    outsideCount: filteredAttributions.filter(r => r.verdict === "outside").length,
  };

  return {
    exportKind: "composition_accounting",
    exportScope: "filtered",
    appliedFilters,
    previewObservedAt: resolvedPreviewObservedAt,
    verifiedAt: resolvedVerifiedAt,
    exportedAt: new Date().toISOString(),
    aggregationRule: "do_not_double_count_composition_and_members",
    traceOnlySections: ["memberBreakdown", "investment", "attributions", "fulfillment", "events", "unassignedEntries"],
    filteredSummaryGroups,
    filteredAttributionSummary,
    fullScopeReference: {
      totalMembers: fullView.members.length,
      totalOrders: fullView.fulfillment.orders.length,
      distinctRentalOrderCount: fullView.fulfillment.distinctRentalOrderCount,
      wholeKitProofStatus: fullView.fulfillment.wholeKitProofStatus,
      verifiedWholeKitCount: fullView.fulfillment.verifiedWholeKitCount,
      handoverGapCount: fullView.fulfillment.handoverGapCount,
      totalAttributions: fullView.attributions.length,
      totalEvents: fullView.events.length,
    },
    view: {
      ...fullView,
      members: filteredMembers,
      groups: filteredSummaryGroups,
      unassignedSummary: summarizeUnassigned(filteredUnassignedMap.values()),
      attributions: filteredAttributions,
      fulfillment: filteredFulfillment,
      events: filteredEvents,
      gaps: filteredGaps,
    },
  };
}

function resolveClosedStatus(
  members: CompositionAccountingMember[],
  views: ReadonlyMap<string, AssetPeriodView | null>,
  basis: TrendQuery["basis"],
): CompositionTrendClosedStatus {
  if (!members.length) return "open";
  const withView = members
    .map(member => views.get(memberKey(member.source.kind, member.source.id)) ?? null)
    .filter(Boolean) as AssetPeriodView[];
  if (!withView.length) return "open";
  const allHaveViews = withView.length === members.length;
  const closedCount = withView.filter(view => view.closed !== null).length;
  const hasAdjusted = withView.some(view => view.adjusted !== null);
  if (allHaveViews && closedCount === members.length) {
    if (basis === "adjusted" && hasAdjusted) return "adjusted";
    return "all_closed";
  }
  if (closedCount > 0) return "partial_closed";
  return "open";
}

function mergeClosedStatuses(statuses: CompositionTrendClosedStatus[]): CompositionTrendClosedStatus {
  if (!statuses.length) return "open";
  if (statuses.every(s => s === "adjusted")) return "adjusted";
  if (statuses.every(s => s === "all_closed" || s === "adjusted")) return statuses.includes("adjusted") ? "adjusted" : "all_closed";
  if (statuses.every(s => s === "open")) return "open";
  return "partial_closed";
}

function resolveActivityStatus(
  versionSlices: CompositionTrendVersionSlice[],
  hasAttributedOrUnassigned: boolean,
  monthGaps: ReadonlySet<string>,
  periodStart: number,
  periodEnd: number,
  firstEffectiveFrom: number,
  closedAtMs: number | null,
): CompositionTrendActivityStatus {
  if (!versionSlices.length) {
    if (periodEnd <= firstEffectiveFrom) return "not_started";
    if (closedAtMs !== null && closedAtMs <= periodStart) return "closed_composition";
    return "no_activity";
  }
  if (hasAttributedOrUnassigned) return "active";
  if ([...monthGaps].some(code => !NON_HISTORY_GAP_CODES.has(code))) return "missing_history";
  return "no_activity";
}

function monthRange(fromMonth: string, throughMonth: string): string[] {
  const result: string[] = [];
  let cursor = fromMonth;
  while (cursor <= throughMonth && result.length < 25) {
    result.push(cursor);
    if (cursor === throughMonth) break;
    cursor = addAccountingMonths(cursor, 1);
  }
  return result;
}

/** 同一 RepeatableRead 事务内按需批读目标窗口成员，复用 projectStatement(serviceGaps) 与 basis.changedAfter(monthCutoff) 内存投影。 */
export async function readCompositionAccountingTrend(
  tx: RentalCoreFactTransaction,
  identity: Partial<RequestIdentity> | undefined,
  history: FixedCompositionEvent[],
  query: TrendQuery,
  loadBasis: CompositionBasisLoader,
  exportOptions?: CompositionExportOptions,
): Promise<CompositionAccountingTrendView> {
  const latestEvent = history.at(-1);
  if (!latestEvent) throw new BadRequestException("固定组合履历为空");
  const head = latestEvent.after;
  const { tenantId, workspaceId } = head;

  const nonCloseEvents = history
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.action !== "close");
  if (!nonCloseEvents.length) throw new BadRequestException("固定组合缺少有效成员版本");

  const allHistoryKinds = new Set<"asset" | "lot">();
  for (const { event } of nonCloseEvents) {
    for (const member of event.after.members) allHistoryKinds.add(member.source.kind);
  }
  let canExport = true;
  const accessFlags: Record<string, { exportable: boolean; depreciation: boolean }> = {};
  for (const kind of [...allHistoryKinds].sort()) {
    const auth = periodAuthority(identity, tenantId, workspaceId, { kind });
    if (!auth.access.exportable) canExport = false;
    accessFlags[kind] = { exportable: auth.access.exportable, depreciation: auth.access.depreciation };
  }
  if (exportOptions?.exporting && !canExport) {
    throw new ForbiddenException("当前身份缺少固定组合经营导出权限");
  }

  const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
    FROM rental_tenant_business_settings WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}`);
  const timeZone = settings[0]?.zone;
  if (settings.length !== 1 || !timeZone || !isValidTimeZone(timeZone)) {
    throw new ConflictException("经营核算需要明确有效的营业时区");
  }

  const verifiedAt = new Date().toISOString();
  const verifiedMs = Date.parse(verifiedAt);
  exportOptions?.onVerifiedAt?.(verifiedAt);

  let observedAt = verifiedAt;
  let observedMs = verifiedMs;
  if (exportOptions?.exporting) {
    if (!exportOptions.previewObservedAt) {
      throw new ConflictException("导出缺少原预览观察时点，无法核实与原预览同版，请重新预览后再导出");
    }
    const previewAtMs = Date.parse(exportOptions.previewObservedAt);
    if (!Number.isFinite(previewAtMs) || previewAtMs > verifiedMs) {
      throw new BadRequestException("原预览观察时点无效或晚于当前复核时点");
    }
    if (history.some(item => Date.parse(item.after.recordedAt) > previewAtMs)) {
      throw new ConflictException("固定组合版本在预览之后已发生变更，请重新核对后再导出");
    }
    observedAt = exportOptions.previewObservedAt;
    observedMs = previewAtMs;
  }

  const closedAt = head.status === "closed" ? head.recordedAt : null;
  const closedAtMs = closedAt ? Date.parse(closedAt) : null;
  const firstEffectiveFrom = Date.parse(nonCloseEvents[0].event.after.effectiveFrom);
  const monthsToRead = monthRange(query.fromMonth, query.throughMonth);

  const rangeStartMs = Date.parse(periodInstant(query.fromMonth, timeZone));
  const rangeEndMs = Date.parse(periodInstant(addAccountingMonths(query.throughMonth, 1), timeZone));
  const liveTrendCutoff = new Date(Math.min(rangeEndMs - 1, verifiedMs)).toISOString();

  const targetMap = new Map<string, AssetPeriodTarget>();
  let earliestOverlapVersionStartMs = rangeStartMs;
  for (const { event, index } of nonCloseEvents) {
    const version = event.after;
    const { effectiveTo } = versionEnding(history, index);
    const vStart = Date.parse(version.effectiveFrom);
    const vEnd = effectiveTo ? Date.parse(effectiveTo) : Infinity;
    const overlapsRange = vStart < rangeEndMs && vEnd > rangeStartMs;
    const relevantForRecorded = query.basis === "recorded" && vStart < rangeEndMs;
    if (!overlapsRange && !relevantForRecorded) continue;
    if (overlapsRange && Number.isFinite(vStart)) {
      earliestOverlapVersionStartMs = Math.min(earliestOverlapVersionStartMs, vStart);
    }
    for (const member of version.members) {
      targetMap.set(memberKey(member.source.kind, member.source.id), { kind: member.source.kind, id: member.source.id });
    }
  }

  // 在同一 RepeatableRead 事务内按需一次性批读多月趋势所需的 DEV-2 原始出租交接（最长追溯至起点前 24 个月内的有效版本起始）
  const maxTrendLookbackStartMs = Date.parse(periodInstant(addAccountingMonths(query.fromMonth, -23), timeZone));
  const trendHandoverStartMs = Math.min(rangeStartMs, Math.max(maxTrendLookbackStartMs, earliestOverlapVersionStartMs));
  const liveTrendHandoverEndMs = Math.min(rangeEndMs, verifiedMs);
  const liveTrendHandoverWindow: AssetUtilizationWindow | undefined =
    targetMap.size > 0 && rangeStartMs < liveTrendHandoverEndMs && trendHandoverStartMs < liveTrendHandoverEndMs
      ? {
          startAt: new Date(trendHandoverStartMs).toISOString(),
          endAt: new Date(liveTrendHandoverEndMs).toISOString(),
          asOf: verifiedAt,
        }
      : undefined;

  const { basisByKey, orders, handoversByKey, handoverStatus } = targetMap.size
    ? await loadBasis([...targetMap.values()], liveTrendCutoff, liveTrendHandoverWindow)
    : {
        basisByKey: new Map<string, CompositionMemberBasis | null>(),
        orders: new Map<string, AssetAccounting>(),
        handoversByKey: new Map<string, AccountingRentalHandovers>(),
        handoverStatus: "not_requested" as CompositionHandoverLoadStatus,
      };
  const effectiveTrendHandoverEndMs = Math.min(rangeEndMs, observedMs);
  const effectiveTrendHandoverWindow: AssetUtilizationWindow | null =
    targetMap.size > 0 && rangeStartMs < effectiveTrendHandoverEndMs && trendHandoverStartMs < effectiveTrendHandoverEndMs
      ? {
          startAt: new Date(trendHandoverStartMs).toISOString(),
          endAt: new Date(effectiveTrendHandoverEndMs).toISOString(),
          asOf: observedAt,
        }
      : null;
  const effectiveTrendHandoverStatus: CompositionHandoverLoadStatus = effectiveTrendHandoverWindow ? handoverStatus : "future_window";

  if (exportOptions?.exporting) {
    for (const basisObj of basisByKey.values()) {
      if (basisObj && basisObj.changedAfter(observedAt)) {
        throw new ConflictException("跨期经营来源在预览之后已发生变更，请重新核对后再导出");
      }
    }
    if (hasHandoverChangedAfter(handoversByKey, observedMs)) {
      throw new ConflictException("跨期原始出租交接在预览之后已发生变更，请重新核对后再导出");
    }
  }

  const rentIndex = new RentIntervalIndex(orders);

  const allTotalItems: Array<{ currency: string; entry: CompositionAccountingEntry }> = [];
  const seenTotalKeys = new Set<string>();
  const totalUnassignedMap = new Map<string, UnassignedRecord>();
  const allGaps = new Set<string>();
  const memberTokens: string[] = [];
  const rawMonths: Array<Omit<CompositionTrendMonth, "fulfillment">> = [];
  const trendFulfillmentMonthInputs: TrendMonthSliceInput[] = [];

  // 跨月按版本归集去重经营条目与有效天数，供换件前后经营效果对比使用
  const revAccMap = new Map<number, {
    event: FixedCompositionEvent;
    index: number;
    effectiveTo: string | null;
    endedBy: CompositionVersionEnding;
    items: Array<{ currency: string; entry: CompositionAccountingEntry }>;
    seenKeys: Set<string>;
    unassignedMap: Map<string, UnassignedRecord>;
    gaps: Set<string>;
    trustedMillis: number;
  }>();

  for (const month of monthsToRead) {
    const period: Period = {
      timeZone,
      startAt: periodInstant(month, timeZone),
      endAt: periodInstant(addAccountingMonths(month, 1), timeZone),
      observedAt,
    };
    const periodStart = Date.parse(period.startAt);
    const periodEnd = Date.parse(period.endAt);
    const isCurrentUnfinishedMonth = observedMs < periodEnd;
    const monthCutoffIso = new Date(Math.min(periodEnd - 1, observedMs)).toISOString();

    const monthViewCache = new Map<string, {
      projected: ProjectedMemberPeriod | null;
      basisObj: CompositionMemberBasis | null;
      rents: RentIntervals;
      changedAfterMonth: boolean;
    }>();
    const loadMember = (kind: "asset" | "lot", id: string) => {
      const key = memberKey(kind, id);
      const cached = monthViewCache.get(key);
      if (cached) return cached;
      const basisObj = basisByKey.get(key) ?? null;
      const projected = projectMemberPeriod(basisObj, month, observedAt, query.basis);
      const rents = rentIndex.forMemberMonth(kind, id, month, query.basis);
      // 直接复用 DEV-2 的同批多截止核对 basis.changedAfter(monthCutoffIso)，覆盖档案、成本、工单、订单与期间事件。
      const changedAfterMonth = basisObj ? basisObj.changedAfter(monthCutoffIso) : false;
      if (projected) memberTokens.push(projected.view.previewToken);
      const loaded = { projected, basisObj, rents, changedAfterMonth };
      monthViewCache.set(key, loaded);
      return loaded;
    };

    const evaluatedCandidates = nonCloseEvents
      .map(({ event, index }) => {
        const version = event.after;
        const { effectiveTo, endedBy } = versionEnding(history, index);
        const start = Math.max(Date.parse(version.effectiveFrom), periodStart);
        const end = Math.min(effectiveTo ? Date.parse(effectiveTo) : Infinity, periodEnd);
        const monthOverlap = start < end
          ? { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() }
          : null;
        const isPriorRecordedCandidate = query.basis === "recorded"
          && monthOverlap === null
          && Date.parse(version.effectiveFrom) < periodEnd
          && effectiveTo !== null
          && Date.parse(effectiveTo) <= periodStart;
        return { event, index, version, effectiveTo, endedBy, monthOverlap, isPriorRecordedCandidate };
      })
      .filter(item => item.monthOverlap !== null || item.isPriorRecordedCandidate);

    const versionSlices: CompositionTrendVersionSlice[] = [];
    const monthItems: Array<{ currency: string; entry: CompositionAccountingEntry }> = [];
    const seenMonthKeys = new Set<string>();
    const monthUnassignedMap = new Map<string, UnassignedRecord>();
    const monthGaps = new Set<string>();
    let hasRetrospectiveRecorded = false;
    let hasLateRecordedFacts = false;
    // 按真实成员期间 (kind, id) 去重当月待调整分类计数，防止当月多次重组重复计数同一成员期间。
    const monthAdjustmentByMember = new Map<string, CompositionGapAdjustment["changeType"]>();
    const monthFinancialOrderIds = new Set<string>();

    for (const slice of evaluatedCandidates) {
      const members: CompositionAccountingMember[] = [];
      const sliceViews = new Map<string, AssetPeriodView | null>();
      const sliceUnassignedMap = new Map<string, UnassignedRecord>();
      let sliceAmountOnly = 0;
      let sliceGapOnly = 0;
      let sliceAmountAndGap = 0;

      for (const member of slice.version.members) {
        const { kind, id } = member.source;
        const mKey = memberKey(kind, id);
        const { projected, basisObj, rents, changedAfterMonth } = loadMember(kind, id);
        if (changedAfterMonth) hasLateRecordedFacts = true;
        sliceViews.set(mKey, projected?.view ?? null);
        const evaluated = memberPeriod(
          member,
          history,
          slice.index,
          slice.effectiveTo,
          projected,
          basisObj,
          changedAfterMonth,
          { month, basis: query.basis },
          period,
          rents,
        );
        const adjType = evaluated.gapAdjustment.changeType;
        if (adjType === "amount_only") sliceAmountOnly += 1;
        else if (adjType === "gap_only") sliceGapOnly += 1;
        else if (adjType === "amount_and_gap") sliceAmountAndGap += 1;
        if (adjType !== "none") monthAdjustmentByMember.set(mKey, adjType);

        members.push(evaluated);
        for (const item of evaluated.unassigned) {
          recordUnassigned(sliceUnassignedMap, {
            memberKind: kind,
            memberId: id,
            currency: evaluated.currency ?? null,
            entry: item.entry,
            reason: item.reason,
          });
        }
      }

      const sliceAssignedCount = members.reduce((sum, m) => sum + m.entries.length, 0);
      if (slice.isPriorRecordedCandidate && sliceAssignedCount === 0 && sliceUnassignedMap.size === 0) {
        continue;
      }
      if (slice.isPriorRecordedCandidate) hasRetrospectiveRecorded = true;

      const sliceGroups = compositionGroups(members);
      const sliceGaps = [...new Set(members.flatMap(m => m.gaps))].sort();
      const sliceClosedStatus = resolveClosedStatus(members, sliceViews, query.basis);

      let revAcc = revAccMap.get(slice.version.revision);
      if (!revAcc) {
        revAcc = {
          event: slice.event,
          index: slice.index,
          effectiveTo: slice.effectiveTo,
          endedBy: slice.endedBy,
          items: [],
          seenKeys: new Set(),
          unassignedMap: new Map(),
          gaps: new Set(),
          trustedMillis: 0,
        };
        revAccMap.set(slice.version.revision, revAcc);
      }
      if (!slice.isPriorRecordedCandidate && slice.monthOverlap) {
        const oStart = Date.parse(slice.monthOverlap.startAt);
        const oEnd = Math.min(Date.parse(slice.monthOverlap.endAt), observedMs);
        const hasHistoryGap = sliceGaps.some(code => !NON_HISTORY_GAP_CODES.has(code));
        // 仅当本切片无历史缺口、无待归属原笔且全部成员币种明确时，该段时长才计入可信覆盖天数
        const allCurrenciesKnown = members.every(m => m.currency !== undefined);
        if (!hasHistoryGap && sliceUnassignedMap.size === 0 && allCurrenciesKnown && oEnd > oStart) {
          revAcc.trustedMillis += (oEnd - oStart);
        }
      }

      for (const m of members) {
        for (const entry of m.entries) {
          if (entry.source === "order") monthFinancialOrderIds.add(entry.sourceId);
        }
        for (const u of m.unassigned) {
          if (u.entry.source === "order") monthFinancialOrderIds.add(u.entry.sourceId);
        }
        if (!m.currency) continue;
        for (const entry of m.entries) {
          const dedupeKey = entryFactKey(m.source.kind, m.source.id, entry);
          if (!seenMonthKeys.has(dedupeKey)) {
            seenMonthKeys.add(dedupeKey);
            monthItems.push({ currency: m.currency, entry });
          }
          if (!seenTotalKeys.has(dedupeKey)) {
            seenTotalKeys.add(dedupeKey);
            allTotalItems.push({ currency: m.currency, entry });
          }
          if (!revAcc.seenKeys.has(dedupeKey)) {
            revAcc.seenKeys.add(dedupeKey);
            revAcc.items.push({ currency: m.currency, entry });
          }
        }
      }
      for (const item of sliceUnassignedMap.values()) {
        recordUnassigned(monthUnassignedMap, item);
        recordUnassigned(totalUnassignedMap, item);
        recordUnassigned(revAcc.unassignedMap, item);
      }
      for (const gap of sliceGaps) {
        monthGaps.add(gap);
        allGaps.add(gap);
        revAcc.gaps.add(gap);
      }

      versionSlices.push({
        revision: slice.version.revision,
        label: slice.version.label,
        action: slice.event.action === "register" ? "register" : "revise",
        effectiveFrom: slice.version.effectiveFrom,
        effectiveTo: slice.effectiveTo,
        endedBy: slice.endedBy,
        recordedAt: slice.version.recordedAt,
        monthOverlap: slice.monthOverlap,
        retrospectiveRecorded: slice.isPriorRecordedCandidate,
        memberCount: slice.version.members.length,
        memberKeys: slice.version.members.map(m => ({
          kind: m.source.kind,
          id: m.source.id,
          label: m.source.label,
          quantity: m.quantity,
          unit: m.source.unit,
          locationId: m.source.locationId,
          itemGroupId: m.source.itemGroupId,
        })),
        changes: diffCompositionMembers(slice.event.before, slice.version),
        groups: sliceGroups,
        unassignedCount: sliceUnassignedMap.size,
        unassignedSummary: summarizeUnassigned(sliceUnassignedMap.values()),
        closedStatus: sliceClosedStatus,
        amountOnlyAdjustmentCount: sliceAmountOnly,
        gapOnlyAdjustmentCount: sliceGapOnly,
        amountAndGapAdjustmentCount: sliceAmountAndGap,
        gapAdjustmentCount: sliceGapOnly + sliceAmountAndGap,
        gaps: sliceGaps,
      });
    }

    const monthGroups = summarizeGroups(monthItems);
    const overlappingSlices = versionSlices.filter(s => !s.retrospectiveRecorded && s.monthOverlap !== null);
    const hasVersionSwitch = overlappingSlices.length > 1;
    const totalOverlapMs = overlappingSlices.reduce(
      (sum, s) => sum + (Date.parse(s.monthOverlap!.endAt) - Date.parse(s.monthOverlap!.startAt)),
      0,
    );
    const isPartialMonth = overlappingSlices.length > 0 && totalOverlapMs < (periodEnd - periodStart);

    const closedStatus = mergeClosedStatuses(versionSlices.map(s => s.closedStatus));
    const activityStatus = resolveActivityStatus(
      versionSlices,
      monthItems.length > 0 || monthUnassignedMap.size > 0,
      monthGaps,
      periodStart,
      periodEnd,
      firstEffectiveFrom,
      closedAtMs,
    );

    let monthAmountOnly = 0;
    let monthGapOnly = 0;
    let monthAmountAndGap = 0;
    for (const adjType of monthAdjustmentByMember.values()) {
      if (adjType === "amount_only") monthAmountOnly += 1;
      else if (adjType === "gap_only") monthGapOnly += 1;
      else if (adjType === "amount_and_gap") monthAmountAndGap += 1;
    }
    const monthGapAdjustmentCount = monthGapOnly + monthAmountAndGap;

    const anomalies = new Set<CompositionTrendAnomaly>();
    if (hasVersionSwitch) anomalies.add("version_switched");
    if (hasRetrospectiveRecorded) anomalies.add("recorded_prior_version");
    if (monthUnassignedMap.size > 0) anomalies.add("unassigned_entries");
    if (monthGaps.has("not_closed")) anomalies.add("open_period");
    if (monthAmountOnly > 0 || monthAmountAndGap > 0 || monthGaps.has("adjustment_pending")) {
      anomalies.add("adjustment_pending");
    }
    if (monthGapAdjustmentCount > 0) anomalies.add("gap_adjustment_pending");
    if ([...monthGaps].some(g => !NON_HISTORY_GAP_CODES.has(g))) {
      anomalies.add("data_gaps");
    }
    for (const group of monthGroups) {
      if (group.amounts.contribution !== null && group.amounts.contribution < 0) anomalies.add("negative_contribution");
      if (group.amounts.afterDepreciation !== null && group.amounts.afterDepreciation < 0) anomalies.add("negative_after_depreciation");
      if (group.amounts.netCash !== null && group.amounts.netCash < 0) anomalies.add("negative_net_cash");
      if (group.expenseBreakdown.maintenanceExpense !== null && group.expenseBreakdown.maintenanceExpense > 0) {
        anomalies.add("maintenance_expense_present");
      }
    }

    trendFulfillmentMonthInputs.push({
      month,
      startAt: period.startAt,
      endAt: period.endAt,
      activeVersions: evaluatedCandidates
        .filter(c => !c.isPriorRecordedCandidate && c.monthOverlap !== null)
        .map(c => ({
          version: c.version,
          effectiveFromMs: Date.parse(c.version.effectiveFrom),
          effectiveToMs: c.effectiveTo ? Date.parse(c.effectiveTo) : Infinity,
        })),
      financialOrderIds: monthFinancialOrderIds,
    });

    rawMonths.push({
      month,
      startAt: period.startAt,
      endAt: period.endAt,
      hasVersionSwitch,
      isPartialMonth,
      isCurrentUnfinishedMonth,
      hasLateRecordedFacts,
      activityStatus,
      closedStatus,
      amountOnlyAdjustmentCount: monthAmountOnly,
      gapOnlyAdjustmentCount: monthGapOnly,
      amountAndGapAdjustmentCount: monthAmountAndGap,
      gapAdjustmentCount: monthGapAdjustmentCount,
      versions: versionSlices,
      groups: monthGroups,
      unassignedCount: monthUnassignedMap.size,
      unassignedSummary: summarizeUnassigned(monthUnassignedMap.values()),
      gaps: [...monthGaps].sort(),
      anomalies: [...anomalies],
    });
  }

  // 一次索引构建多月真实履约趋势、全期去重履约汇总与分版本履约贡献
  const trendFulfillment = buildCompositionTrendFulfillment({
    history,
    months: trendFulfillmentMonthInputs,
    orders,
    handoversByKey,
    handoverStatus: effectiveTrendHandoverStatus,
    handoverWindow: effectiveTrendHandoverWindow,
    rangeStartMs,
    rangeEndMs,
    effectiveObservedMs: observedMs,
    closedAtMs,
  });

  const months: CompositionTrendMonth[] = rawMonths.map(row => ({
    ...row,
    fulfillment: trendFulfillment.byMonth.get(row.month)!,
  }));

  const revisionSummaries: CompositionRevisionOperatingSummary[] = [...revAccMap.values()]
    .sort((a, b) => a.event.after.revision - b.event.after.revision)
    .map(acc => {
      const version = acc.event.after;
      const vStart = Date.parse(version.effectiveFrom);
      const vEnd = acc.effectiveTo ? Date.parse(acc.effectiveTo) : Infinity;
      const obsStart = Math.max(vStart, rangeStartMs);
      const obsEnd = Math.min(vEnd, rangeEndMs, observedMs);
      const effMs = obsEnd > obsStart ? obsEnd - obsStart : 0;
      const trustedMs = Math.min(acc.trustedMillis, effMs);
      const effectiveOperatingDays = Math.round((effMs / 86_400_000) * 100) / 100;
      const trustedCoverageDays = Math.round((trustedMs / 86_400_000) * 100) / 100;
      const revFul = trendFulfillment.byRevision.get(version.revision) ?? {
        handoverStatus: effectiveTrendHandoverStatus,
        holdingEvidenceStatus: effectiveTrendHandoverStatus === "loaded" ? "verified" as const : "missing" as const,
        distinctRentalOrderCount: 0,
        coHeldOrderCount: 0,
        coHeldDurationMillis: "0",
        anyMemberHeldDurationMillis: "0",
        memberQuantityHeldDurationMillis: "0",
        soloRentalOrderCount: 0,
        partialMembersOrderCount: 0,
        cumulativeNeverCoHeldCount: 0,
        incompleteEvidenceOrderCount: 0,
      };
      return {
        revision: version.revision,
        label: version.label,
        action: acc.event.action === "register" ? "register" : "revise",
        effectiveFrom: version.effectiveFrom,
        effectiveTo: acc.effectiveTo,
        endedBy: acc.endedBy,
        observedStartAt: new Date(obsStart).toISOString(),
        observedEndAt: new Date(Math.max(obsStart, obsEnd)).toISOString(),
        effectiveMillis: String(effMs),
        effectiveOperatingDays,
        trustedMillis: String(trustedMs),
        trustedCoverageDays,
        memberCount: version.members.length,
        memberKeys: version.members.map(m => ({
          kind: m.source.kind,
          id: m.source.id,
          label: m.source.label,
          quantity: m.quantity,
          unit: m.source.unit,
          locationId: m.source.locationId,
          itemGroupId: m.source.itemGroupId,
        })),
        changes: diffCompositionMembers(acc.event.before, version),
        groups: summarizeGroups(acc.items),
        unassignedCount: acc.unassignedMap.size,
        unassignedSummary: summarizeUnassigned(acc.unassignedMap.values()),
        fulfillment: revFul,
        gaps: [...acc.gaps].sort(),
      };
    });

  const totals = summarizeGroups(allTotalItems);
  const unassignedSummary = summarizeUnassigned(totalUnassignedMap.values());
  const gapsList = [...allGaps].sort();
  const handoverFactsVersions = [...handoversByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, ho]) => ({ key, factsVersion: stableHandoverFingerprint(ho) }));
  const previewToken = requestFingerprint({
    kind: "composition_accounting_trend_v2",
    tenantId,
    workspaceId,
    id: head.id,
    headRevision: history.length,
    fromMonth: query.fromMonth,
    throughMonth: query.throughMonth,
    basis: query.basis,
    timeZone,
    previewObservedAt: observedAt,
    accessFlags,
    handoverStatus: effectiveTrendHandoverStatus,
    handoverFactsVersions,
    memberTokens,
    monthSignatures: months.map(m => ({
      month: m.month,
      revs: m.versions.map(v => `${v.revision}:${v.retrospectiveRecorded ? "r" : "o"}`),
      late: m.hasLateRecordedFacts,
      adj: [m.amountOnlyAdjustmentCount, m.gapOnlyAdjustmentCount, m.amountAndGapAdjustmentCount],
      fulfillment: m.fulfillment,
    })),
    totals,
    unassignedSummary,
    fulfillmentSummary: trendFulfillment.summary,
    revisionSummaries,
    gaps: gapsList,
  });
  if (exportOptions?.exporting) {
    if (!exportOptions.previewToken || exportOptions.previewToken !== previewToken) {
      throw new ConflictException("固定组合跨期趋势预览或原来源已变化，请重新核对后再导出");
    }
    if (exportOptions.filteredAnomaly && exportOptions.onFilteredTrendFulfillment) {
      const matchedMonthSet = new Set(filterTrendMonthsByAnomaly(months, exportOptions.filteredAnomaly).map(m => m.month));
      if (matchedMonthSet.size > 0 && matchedMonthSet.size < months.length) {
        const filteredInputs = trendFulfillmentMonthInputs.filter(item => matchedMonthSet.has(item.month));
        const filteredStartMs = Date.parse(filteredInputs[0].startAt);
        const filteredEndMs = Date.parse(filteredInputs[filteredInputs.length - 1].endAt);
        const filteredFul = buildCompositionTrendFulfillment({
          history,
          months: filteredInputs,
          orders,
          handoversByKey,
          handoverStatus: effectiveTrendHandoverStatus,
          handoverWindow: effectiveTrendHandoverWindow,
          rangeStartMs: filteredStartMs,
          rangeEndMs: filteredEndMs,
          effectiveObservedMs: observedMs,
          closedAtMs,
        });
        exportOptions.onFilteredTrendFulfillment(filteredFul.summary);
      }
    }
  }

  return {
    id: head.id,
    headRevision: history.length,
    label: head.label,
    status: head.status,
    closedAt,
    fromMonth: query.fromMonth,
    throughMonth: query.throughMonth,
    basis: query.basis,
    snapshotMode: snapshotModeOf(query.basis),
    timeZone,
    observedAt,
    previewToken,
    canExport,
    months,
    totals,
    unassignedSummary,
    fulfillmentSummary: trendFulfillment.summary,
    revisionSummaries,
    gaps: gapsList,
  };
}

export async function exportCompositionAccountingTrend(
  tx: RentalCoreFactTransaction,
  identity: Partial<RequestIdentity> | undefined,
  history: FixedCompositionEvent[],
  query: TrendExportQuery,
  loadBasis: CompositionBasisLoader,
): Promise<CompositionAccountingTrendExport> {
  const { previewToken, previewObservedAt, exportScope, anomaly, ...readQuery } = query;
  let verifiedAt = "";
  let exactFilteredFulfillment: CompositionAccountingTrendView["fulfillmentSummary"] | null = null;
  const fullView = await readCompositionAccountingTrend(tx, identity, history, readQuery, loadBasis, {
    exporting: true,
    previewToken,
    previewObservedAt,
    onVerifiedAt: value => {
      verifiedAt = value;
    },
    ...(exportScope === "filtered" && anomaly
      ? {
          filteredAnomaly: anomaly,
          onFilteredTrendFulfillment: summary => {
            exactFilteredFulfillment = summary;
          },
        }
      : {}),
  });
  const resolvedPreviewObservedAt = fullView.observedAt;
  const resolvedVerifiedAt = verifiedAt || new Date().toISOString();

  if (exportScope !== "filtered") {
    return {
      exportKind: "composition_accounting_trend",
      exportScope: "full",
      appliedFilters: {},
      previewObservedAt: resolvedPreviewObservedAt,
      verifiedAt: resolvedVerifiedAt,
      exportedAt: new Date().toISOString(),
      aggregationRule: "do_not_double_count_composition_and_members",
      traceOnlySections: ["versions", "unassignedSummary", "fulfillmentSummary", "revisionSummaries"],
      filteredTotals: null,
      fullScopeReference: null,
      view: fullView,
    };
  }

  const filteredMonths = filterTrendMonthsByAnomaly(fullView.months, anomaly);
  const filteredTotals = aggregateTrendGroupsByCurrencyTax(filteredMonths);
  const { unassignedSummary: filteredUnassigned, gaps: filteredGaps } = summarizeFilteredTrendUnassignedAndGaps(filteredMonths);
  const filteredFulfillmentSummary =
    exactFilteredFulfillment ?? summarizeFilteredTrendFulfillment(filteredMonths, fullView.fulfillmentSummary);
  const activeFilteredRevs = new Set(filteredMonths.flatMap(m => m.versions.map(v => v.revision)));
  const filteredRevisionSummaries = filteredMonths.length
    ? fullView.revisionSummaries.filter(r => activeFilteredRevs.has(r.revision))
    : [];
  return {
    exportKind: "composition_accounting_trend",
    exportScope: "filtered",
    appliedFilters: anomaly ? { anomaly } : {},
    previewObservedAt: resolvedPreviewObservedAt,
    verifiedAt: resolvedVerifiedAt,
    exportedAt: new Date().toISOString(),
    aggregationRule: "do_not_double_count_composition_and_members",
    traceOnlySections: ["versions", "unassignedSummary", "fulfillmentSummary", "revisionSummaries"],
    filteredTotals,
    fullScopeReference: {
      totalMonths: fullView.months.length,
      periodDistinctRentalOrderCount: fullView.fulfillmentSummary.periodDistinctRentalOrderCount,
      handoverGapCount: fullView.fulfillmentSummary.handoverGapCount,
    },
    view: {
      ...fullView,
      months: filteredMonths,
      totals: filteredTotals,
      unassignedSummary: filteredUnassigned,
      fulfillmentSummary: filteredFulfillmentSummary,
      revisionSummaries: filteredRevisionSummaries,
      gaps: filteredGaps,
    },
  };
}
