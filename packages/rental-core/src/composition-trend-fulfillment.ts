/**
 * 固定组合多月履约经营趋势引擎与实时交接变更检测模块（REX-ALC-01 / 04 / 06）。
 * 1. 多月趋势履约（buildCompositionTrendFulfillment）：
 *    - 复用同事务批量读取的 DEV-2 rentalHandovers，在请求内建立一次索引，绝不逐月逐单查库；
 *    - 逐月严格按历史观察截止时点（min(monthEnd, effectiveObservedMs)）裁剪归还、部分归还、换货与月末在租余量；
 *    - 跨月换件后，旧成员在换出前已领取的在租订单继续在后续月份追踪期初延续、本期归还与期末在租，
 *      确保“上月期末在租 === 下月期初延续”与“期初 + 本月新领 === 本月新还 + 期末在租”严格勾稽，同时绝不纳入换出后新领；
 *    - 沿真实半开交接区间分别累计全员足量共持时长、任一成员持有并集时长（排除全还再领空档、多成员重叠不重复计订单时长）
 *      以及成员件时（Σ 持有数量 × 时长，件·毫秒），并明确标注 holdingEvidenceStatus（verified / partial / missing）；
 *    - 跨月汇总严格按原 orderId 去重订单数、按 pickup.batchId 去重业务领取批号、按 pickup.sourceAllocationId 去重分配领取来源。
 * 2. 预览后实时交接变动检测（hasHandoverChangedAfter）：
 *    - 配合 DEV-2 AccountingRentalHandovers.factsVersion，校验预览时点 T1 与当前复核时点 T2 之间是否发生任何新领取、归还、换货或冻结切片变更。
 */
import type { AssetAccounting } from "./asset-accounting";
import type { FixedComposition, FixedCompositionEvent } from "./fixed-compositions";
import type { AccountingRentalHandover, AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import type {
  CompositionFulfillmentCoverageScope,
  CompositionHandoverLoadStatusContract,
  CompositionHoldingEvidenceStatus,
  CompositionTrendFulfillmentMonth,
  CompositionTrendFulfillmentSummary,
  CompositionTrendVersionFulfillmentContribution,
} from "./composition-accounting";

const TREND_DEDUPE_NOTE =
  "跨期去重订单数按原订单号去重，业务领取批号按原领取批号（batchId）去重，分配领取来源按原分配号（sourceAllocationId）去重，均严禁将各月计数直接相加；仅发生收退款、核减或冲回的历史单已单独列示。";

/** 检测 DEV-2 实时交接结果中是否有任何原始事实在 (previewObservedMs, verifiedMs] 期间发生或登记。 */
export function hasHandoverChangedAfter(
  handoversByKey: ReadonlyMap<string, AccountingRentalHandovers>,
  previewObservedMs: number,
): boolean {
  const afterPreview = (iso: string | null | undefined): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) && ms > previewObservedMs;
  };
  for (const ho of handoversByKey.values()) {
    const winEnd = ho.window.endAt;
    for (const entry of ho.entries) {
      if (
        afterPreview(entry.pickup.pickedUpAt)
        || afterPreview(entry.orderUpdatedAt)
        || afterPreview(entry.allocationCreatedAt)
        || afterPreview(entry.allocationUpdatedAt)
        || afterPreview(entry.sourceCreatedAt)
        || afterPreview(entry.sourceUpdatedAt)
        || afterPreview(entry.returned?.occurredAt)
        || afterPreview(entry.returned?.recordedAt)
        || afterPreview(entry.received?.occurredAt)
        || afterPreview(entry.received?.recordedAt)
        || afterPreview(entry.exchangeIn?.occurredAt)
        || afterPreview(entry.exchangeOut?.occurredAt)
      ) {
        return true;
      }
      for (const slice of entry.rent) {
        if (afterPreview(slice.recordedAt)) return true;
      }
    }
    for (const seg of ho.registered ?? []) {
      if (afterPreview(seg.startAt) || (seg.endAt !== winEnd && afterPreview(seg.endAt))) return true;
    }
    for (const conf of ho.capacityConflicts ?? []) {
      if (afterPreview(conf.startAt) || (conf.endAt !== winEnd && afterPreview(conf.endAt))) return true;
    }
    for (const gap of ho.gaps) {
      if (afterPreview(gap.startAt) || (gap.endAt !== winEnd && afterPreview(gap.endAt))) return true;
    }
  }
  return false;
}

export interface TrendMonthSliceInput {
  month: string;
  startAt: string;
  endAt: string;
  activeVersions: Array<{
    version: FixedComposition;
    effectiveFromMs: number;
    effectiveToMs: number;
  }>;
  /** 当月存在财务分录或待归属的原订单 ID 集合（用于识别仅资金变化的历史单）。 */
  financialOrderIds: ReadonlySet<string>;
}

/** 游标扫描单个订单在指定组合版本有效区间内的半开持有区间：同步产出全员足量共持区间与任一成员持有并集/件时区间。 */
function collectOrderVersionHoldingIntervals(input: {
  versionMembers: FixedComposition["members"];
  handoversByMember: ReadonlyMap<string, readonly AccountingRentalHandover[]>;
  registeredByMember: ReadonlyMap<string, ReadonlyArray<{ startMs: number; endMs: number; quantity: number }>>;
  versionStartMs: number;
  versionEndMs: number;
  cutoffMs: number;
}): {
  coHeldIntervals: Array<{ startMs: number; endMs: number; sameBatch: boolean }>;
  anyHeldIntervals: Array<{ startMs: number; endMs: number; totalQty: number }>;
  sameBatchCoHeld: boolean;
  registeredBelowReq: boolean;
} {
  const { versionMembers, handoversByMember, registeredByMember, versionStartMs, versionEndMs, cutoffMs } = input;
  const upperMs = Math.min(versionEndMs, cutoffMs);
  if (!versionMembers.length || versionStartMs >= upperMs) {
    return { coHeldIntervals: [], anyHeldIntervals: [], sameBatchCoHeld: false, registeredBelowReq: false };
  }

  type Delta = {
    memberDeltas: Map<string, number>;
    batchDeltas: Map<string, Map<string, number>>;
  };
  const timeline = new Map<number, Delta>();
  const ensure = (at: number): Delta => {
    let d = timeline.get(at);
    if (!d) {
      d = { memberDeltas: new Map(), batchDeltas: new Map() };
      timeline.set(at, d);
    }
    return d;
  };
  const add = (at: number, mKey: string, batchId: string, dq: number) => {
    const d = ensure(at);
    d.memberDeltas.set(mKey, (d.memberDeltas.get(mKey) ?? 0) + dq);
    let bMap = d.batchDeltas.get(batchId);
    if (!bMap) {
      bMap = new Map();
      d.batchDeltas.set(batchId, bMap);
    }
    bMap.set(mKey, (bMap.get(mKey) ?? 0) + dq);
  };

  for (const vm of versionMembers) {
    const mKey = `${vm.source.kind}:${vm.source.id}`;
    for (const row of handoversByMember.get(mKey) ?? []) {
      const pMs = Date.parse(row.pickup.pickedUpAt);
      if (!Number.isFinite(pMs) || pMs >= upperMs) continue;
      const rawRMs = row.returned ? Date.parse(row.returned.occurredAt) : upperMs;
      const effRMs = Number.isFinite(rawRMs) && rawRMs <= cutoffMs ? rawRMs : upperMs;
      if (effRMs <= pMs) continue;
      add(pMs, mKey, row.pickup.batchId, row.quantity);
      add(effRMs, mKey, row.pickup.batchId, -row.quantity);
    }
    for (const seg of registeredByMember.get(mKey) ?? []) {
      if (Number.isFinite(seg.startMs)) ensure(seg.startMs);
      if (Number.isFinite(seg.endMs)) ensure(seg.endMs);
    }
  }
  if (!timeline.size) {
    return { coHeldIntervals: [], anyHeldIntervals: [], sameBatchCoHeld: false, registeredBelowReq: false };
  }

  ensure(versionStartMs);
  ensure(upperMs);
  const times = [...timeline.keys()].sort((a, b) => a - b);

  const regCursors = new Map<string, number>();
  for (const vm of versionMembers) regCursors.set(`${vm.source.kind}:${vm.source.id}`, 0);

  const activeQty = new Map<string, number>();
  const activeBatch = new Map<string, Map<string, number>>();
  const coHeldIntervals: Array<{ startMs: number; endMs: number; sameBatch: boolean }> = [];
  const anyHeldIntervals: Array<{ startMs: number; endMs: number; totalQty: number }> = [];
  let sameBatchCoHeld = false;
  let registeredBelowReq = false;

  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const delta = timeline.get(t)!;
    // 同一毫秒合并全部领取/归还/换货变化后再判定随后的正时长区间 [t, nextT)
    for (const [mKey, dq] of delta.memberDeltas) {
      activeQty.set(mKey, (activeQty.get(mKey) ?? 0) + dq);
    }
    for (const [batchId, bMap] of delta.batchDeltas) {
      let cur = activeBatch.get(batchId);
      if (!cur) {
        cur = new Map();
        activeBatch.set(batchId, cur);
      }
      for (const [mKey, dq] of bMap) {
        const next = (cur.get(mKey) ?? 0) + dq;
        if (next === 0) cur.delete(mKey);
        else cur.set(mKey, next);
      }
      if (!cur.size) activeBatch.delete(batchId);
    }
    if (i + 1 >= times.length) break;
    const nextT = times[i + 1];
    if (nextT <= t || t < versionStartMs || nextT > upperMs) continue;

    let totalHeldQty = 0;
    let allOk = versionMembers.length > 1;
    for (const vm of versionMembers) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const qty = activeQty.get(mKey) ?? 0;
      if (qty > 0) totalHeldQty += qty;
      const segs = registeredByMember.get(mKey);
      if (segs && segs.length) {
        let cur = regCursors.get(mKey) ?? 0;
        while (cur < segs.length && segs[cur].endMs <= t) cur++;
        regCursors.set(mKey, cur);
        const seg = cur < segs.length ? segs[cur] : undefined;
        if (seg && seg.startMs <= t && seg.endMs >= nextT && seg.quantity < vm.quantity) {
          registeredBelowReq = true;
          allOk = false;
        }
      }
      if (qty < vm.quantity) allOk = false;
    }

    if (totalHeldQty > 0) {
      const lastAny = anyHeldIntervals.at(-1);
      if (lastAny && lastAny.endMs === t && lastAny.totalQty === totalHeldQty) lastAny.endMs = nextT;
      else anyHeldIntervals.push({ startMs: t, endMs: nextT, totalQty: totalHeldQty });
    }

    if (!allOk) continue;

    let segSameBatch = false;
    for (const bMap of activeBatch.values()) {
      if (versionMembers.every(vm => (bMap.get(`${vm.source.kind}:${vm.source.id}`) ?? 0) >= vm.quantity)) {
        segSameBatch = true;
        sameBatchCoHeld = true;
        break;
      }
    }
    const last = coHeldIntervals.at(-1);
    if (last && last.endMs === t && last.sameBatch === segSameBatch) last.endMs = nextT;
    else coHeldIntervals.push({ startMs: t, endMs: nextT, sameBatch: segSameBatch });
  }

  return { coHeldIntervals, anyHeldIntervals, sameBatchCoHeld, registeredBelowReq };
}

function overlapMillis(intervals: ReadonlyArray<{ startMs: number; endMs: number }>, winStart: number, winEnd: number): bigint {
  let sum = 0n;
  for (const iv of intervals) {
    const a = Math.max(iv.startMs, winStart);
    const b = Math.min(iv.endMs, winEnd);
    if (b > a) sum += BigInt(b - a);
  }
  return sum;
}

function overlapQuantityMillis(
  intervals: ReadonlyArray<{ startMs: number; endMs: number; totalQty: number }>,
  winStart: number,
  winEnd: number,
): bigint {
  let sum = 0n;
  for (const iv of intervals) {
    const a = Math.max(iv.startMs, winStart);
    const b = Math.min(iv.endMs, winEnd);
    if (b > a && iv.totalQty > 0) sum += BigInt(b - a) * BigInt(iv.totalQty);
  }
  return sum;
}

function emptyFulfillmentMonth(
  handoverStatus: CompositionHandoverLoadStatusContract,
  gaps: string[] = [],
  cashOnlyCount = 0,
): CompositionTrendFulfillmentMonth {
  return {
    handoverStatus,
    coverageScope: handoverStatus === "loaded" ? "version_window_covered" : "handover_unavailable",
    distinctRentalOrderCount: 0,
    newPickupOrderCount: 0,
    newPickupBatchCount: 0,
    newPickupAllocationCount: 0,
    carryoverActiveOrderCount: 0,
    openingCarryoverQuantity: null,
    newPickedUpQuantity: null,
    fullReturnOrderCount: 0,
    partialReturnOrderCount: 0,
    newReturnedQuantity: null,
    exchangedOrderCount: 0,
    endingOpenOrderCount: 0,
    endingOpenQuantity: null,
    firstCoHeldInMonthOrderCount: 0,
    coHeldOrderCount: 0,
    coHeldDurationMillis: "0",
    anyMemberHeldDurationMillis: "0",
    memberQuantityHeldDurationMillis: "0",
    holdingEvidenceStatus: handoverStatus === "loaded" ? "verified" : "missing",
    samePickupBatchCoHeldCount: 0,
    multiPickupCoHeldCount: 0,
    cumulativeNeverCoHeldCount: 0,
    soloMemberRentalCount: 0,
    partialMembersSameOrderCount: 0,
    insufficientQtyOrderCount: 0,
    incompleteEvidenceOrderCount: 0,
    cashOnlyHistoricalOrderCount: cashOnlyCount,
    handoverGapCount: gaps.length,
    gaps,
  };
}

/** 一次遍历构建多月履约趋势、跨月去重汇总及分版本履约贡献（无重复查库、无跨月/跨版双计、跨版延续勾稽闭环）。 */
export function buildCompositionTrendFulfillment(input: {
  history: readonly FixedCompositionEvent[];
  months: readonly TrendMonthSliceInput[];
  orders: ReadonlyMap<string, AssetAccounting>;
  handoversByKey: ReadonlyMap<string, AccountingRentalHandovers>;
  handoverStatus: CompositionHandoverLoadStatusContract;
  handoverWindow: { startAt: string; endAt: string; asOf: string } | null;
  rangeStartMs: number;
  rangeEndMs: number;
  effectiveObservedMs: number;
  closedAtMs: number | null;
}): {
  byMonth: Map<string, CompositionTrendFulfillmentMonth>;
  summary: CompositionTrendFulfillmentSummary;
  byRevision: Map<number, {
    handoverStatus: CompositionHandoverLoadStatusContract;
    holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
    distinctRentalOrderCount: number;
    coHeldOrderCount: number;
    coHeldDurationMillis: string;
    anyMemberHeldDurationMillis: string;
    memberQuantityHeldDurationMillis: string;
    soloRentalOrderCount: number;
    partialMembersOrderCount: number;
    cumulativeNeverCoHeldCount: number;
    incompleteEvidenceOrderCount: number;
  }>;
} {
  const {
    history,
    months,
    orders,
    handoversByKey,
    handoverStatus,
    handoverWindow,
    rangeStartMs,
    rangeEndMs,
    effectiveObservedMs,
    closedAtMs,
  } = input;

  const rangeCutoffMs = Math.min(rangeEndMs, effectiveObservedMs);
  const byMonth = new Map<string, CompositionTrendFulfillmentMonth>();
  const byRevision = new Map<number, {
    handoverStatus: CompositionHandoverLoadStatusContract;
    holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
    distinctRentalOrderCount: number;
    coHeldOrderCount: number;
    coHeldDurationMillis: string;
    anyMemberHeldDurationMillis: string;
    memberQuantityHeldDurationMillis: string;
    soloRentalOrderCount: number;
    partialMembersOrderCount: number;
    cumulativeNeverCoHeldCount: number;
    incompleteEvidenceOrderCount: number;
  }>();

  const nonCloseVersions = history
    .map((ev, idx) => ({ ev, idx }))
    .filter(({ ev }) => ev.action !== "close")
    .map(({ ev, idx }) => {
      const next = history[idx + 1];
      return {
        version: ev.after,
        effectiveFromMs: Date.parse(ev.after.effectiveFrom),
        effectiveToMs: next ? Date.parse(next.after.recordedAt) : Infinity,
      };
    });

  if (handoverStatus !== "loaded" || !handoverWindow) {
    const statusGap = handoverStatus === "forbidden"
      ? ["handover_access_restricted"]
      : handoverStatus === "read_limit"
        ? ["handover_read_limit_exceeded"]
        : handoverStatus === "future_window"
          ? ["future_window"]
          : [];
    for (const m of months) {
      byMonth.set(m.month, emptyFulfillmentMonth(handoverStatus, statusGap, m.financialOrderIds.size));
    }
    for (const v of nonCloseVersions) {
      byRevision.set(v.version.revision, {
        handoverStatus,
        holdingEvidenceStatus: "missing",
        distinctRentalOrderCount: 0,
        coHeldOrderCount: 0,
        coHeldDurationMillis: "0",
        anyMemberHeldDurationMillis: "0",
        memberQuantityHeldDurationMillis: "0",
        soloRentalOrderCount: 0,
        partialMembersOrderCount: 0,
        cumulativeNeverCoHeldCount: 0,
        incompleteEvidenceOrderCount: 0,
      });
    }
    const allFinancialOrderIds = new Set<string>();
    for (const m of months) for (const oid of m.financialOrderIds) allFinancialOrderIds.add(oid);
    return {
      byMonth,
      byRevision,
      summary: {
        handoverStatus,
        coverageScope: "handover_unavailable",
        handoverWindow,
        periodDistinctRentalOrderCount: 0,
        periodNewPickupOrderCount: 0,
        periodUniquePickupBatchCount: 0,
        periodUniquePickupAllocationCount: 0,
        openingCarryoverOrderCount: 0,
        openingCarryoverQuantity: null,
        periodFullReturnOrderCount: 0,
        periodPartialReturnOrderCount: 0,
        periodExchangedOrderCount: 0,
        endingOpenOrderCount: 0,
        endingOpenQuantity: null,
        periodFirstCoHeldOrderCount: 0,
        periodCoHeldOrderCount: 0,
        periodCoHeldDurationMillis: "0",
        periodAnyMemberHeldDurationMillis: "0",
        periodMemberQuantityHeldDurationMillis: "0",
        holdingEvidenceStatus: "missing",
        periodSameBatchCoHeldCount: 0,
        periodMultiPickupCoHeldCount: 0,
        periodCumulativeNeverCoHeldCount: 0,
        periodSoloRentalCount: 0,
        periodPartialMembersCount: 0,
        periodInsufficientQtyCount: 0,
        periodIncompleteEvidenceCount: 0,
        periodCashOnlyHistoricalOrderCount: allFinancialOrderIds.size,
        versionContributions: [],
        handoverGapCount: statusGap.length,
        gaps: statusGap,
        dedupeNote: TREND_DEDUPE_NOTE,
      },
    };
  }

  // 构建每个历史成员在组合中真实生效区间索引，确保换出成员在换出前已领订单继续跨月勾稽归还，且换出后独立新领不混入。
  const memberEffectiveRanges = new Map<string, Array<{ startMs: number; endMs: number }>>();
  for (const v of nonCloseVersions) {
    for (const vm of v.version.members) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const list = memberEffectiveRanges.get(mKey) ?? [];
      list.push({ startMs: v.effectiveFromMs, endMs: v.effectiveToMs });
      memberEffectiveRanges.set(mKey, list);
    }
  }
  const wasMemberInCompositionAt = (mKey: string, instantMs: number): boolean => {
    const ranges = memberEffectiveRanges.get(mKey);
    if (!ranges) return false;
    return ranges.some(r => instantMs >= r.startMs && instantMs < r.endMs);
  };

  const handoversByOrder = new Map<string, Map<string, AccountingRentalHandover[]>>();
  const registeredByMember = new Map<string, Array<{ startMs: number; endMs: number; quantity: number }>>();
  const gapsByMember = new Map<string, AccountingRentalHandovers["gaps"]>();
  const conflictsByMember = new Map<string, NonNullable<AccountingRentalHandovers["capacityConflicts"]>>();
  const globalGaps = new Set<string>();
  let totalHandoverGapCount = 0;

  for (const [mKey, ho] of handoversByKey) {
    gapsByMember.set(mKey, ho.gaps);
    conflictsByMember.set(mKey, ho.capacityConflicts ?? []);
    totalHandoverGapCount += ho.gaps.length;
    for (const g of ho.gaps) globalGaps.add(g.reason);
    if (ho.capacityConflicts?.length) globalGaps.add("overlapping_rent");
    if (ho.registered?.length) {
      const sorted = ho.registered
        .map(r => ({ startMs: Date.parse(r.startAt), endMs: Date.parse(r.endAt), quantity: r.quantity }))
        .filter(r => Number.isFinite(r.startMs) && Number.isFinite(r.endMs) && r.endMs > r.startMs)
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      registeredByMember.set(mKey, sorted);
    }
    for (const entry of ho.entries) {
      const pMs = Date.parse(entry.pickup.pickedUpAt);
      if (!Number.isFinite(pMs) || pMs > rangeCutoffMs) continue;
      let mMap = handoversByOrder.get(entry.orderId);
      if (!mMap) {
        mMap = new Map();
        handoversByOrder.set(entry.orderId, mMap);
      }
      const list = mMap.get(mKey) ?? [];
      list.push(entry);
      mMap.set(mKey, list);
    }
  }

  type OrderVersionEval = {
    revision: number;
    coHeldIntervals: Array<{ startMs: number; endMs: number; sameBatch: boolean }>;
    anyHeldIntervals: Array<{ startMs: number; endMs: number; totalQty: number }>;
    firstCoHeldMs: number | null;
    sameBatchCoHeld: boolean;
    registeredBelowReq: boolean;
    presentMemberCount: number;
    requiredMemberCount: number;
    sufficientCumulativeCount: number;
    hasScopedConflict: boolean;
  };
  const orderVersionEvals = new Map<string, Map<number, OrderVersionEval>>();
  const versionOrderSets = new Map<number, {
    distinctOrders: Set<string>;
    coHeldOrders: Set<string>;
    coHeldMillis: bigint;
    anyHeldMillis: bigint;
    qtyHeldMillis: bigint;
    hasGapOrConflict: boolean;
    soloOrders: Set<string>;
    partialOrders: Set<string>;
    neverCoHeldOrders: Set<string>;
    incompleteOrders: Set<string>;
  }>();

  for (const v of nonCloseVersions) {
    versionOrderSets.set(v.version.revision, {
      distinctOrders: new Set(),
      coHeldOrders: new Set(),
      coHeldMillis: 0n,
      anyHeldMillis: 0n,
      qtyHeldMillis: 0n,
      hasGapOrConflict: false,
      soloOrders: new Set(),
      partialOrders: new Set(),
      neverCoHeldOrders: new Set(),
      incompleteOrders: new Set(),
    });
  }

  const handoverWindowStartMs = Date.parse(handoverWindow.startAt);
  const earliestCompositionStartMs = nonCloseVersions.length ? nonCloseVersions[0].effectiveFromMs : rangeStartMs;
  const coverageScope: CompositionFulfillmentCoverageScope =
    handoverWindowStartMs <= earliestCompositionStartMs ? "full_order_covered" : "version_window_covered";

  for (const [orderId, memberMap] of handoversByOrder) {
    const revMap = new Map<number, OrderVersionEval>();
    orderVersionEvals.set(orderId, revMap);

    for (const v of nonCloseVersions) {
      const vUpper = Math.min(v.effectiveToMs, rangeCutoffMs);
      if (v.effectiveFromMs >= vUpper) continue;
      if (vUpper <= rangeStartMs || v.effectiveFromMs >= rangeEndMs) continue;

      let presentMemberCount = 0;
      let sufficientCumulativeCount = 0;
      let hasScopedConflict = false;
      const versionHandoversByMember = new Map<string, AccountingRentalHandover[]>();

      for (const vm of v.version.members) {
        const mKey = `${vm.source.kind}:${vm.source.id}`;
        const rows = (memberMap.get(mKey) ?? []).filter(row => {
          const pMs = Date.parse(row.pickup.pickedUpAt);
          if (closedAtMs !== null && pMs >= closedAtMs) return false;
          const rMs = row.returned ? Date.parse(row.returned.occurredAt) : rangeCutoffMs;
          const effR = Number.isFinite(rMs) && rMs <= rangeCutoffMs ? rMs : rangeCutoffMs;
          return effR > pMs && pMs < vUpper && effR > v.effectiveFromMs;
        });
        if (!rows.length) continue;
        presentMemberCount += 1;
        versionHandoversByMember.set(mKey, rows);

        const allocIds = new Set(rows.map(r => r.allocationId));
        let minP = Infinity;
        let maxR = -Infinity;
        const bySrc = new Map<string, number>();
        for (const row of rows) {
          const pMs = Date.parse(row.pickup.pickedUpAt);
          const rMs = row.returned ? Date.parse(row.returned.occurredAt) : rangeCutoffMs;
          const effR = Number.isFinite(rMs) && rMs <= rangeCutoffMs ? rMs : rangeCutoffMs;
          minP = Math.min(minP, pMs);
          maxR = Math.max(maxR, effR);
          const prev = bySrc.get(row.pickup.sourceAllocationId) ?? 0;
          bySrc.set(row.pickup.sourceAllocationId, vm.source.kind === "lot" ? prev + row.quantity : Math.max(prev, row.pickup.quantity));
        }
        const deliveredQty = [...bySrc.values()].reduce((s, q) => s + q, 0);
        if (deliveredQty >= vm.quantity) sufficientCumulativeCount += 1;

        for (const gap of gapsByMember.get(mKey) ?? []) {
          if (gap.reason !== "source_conflict") continue;
          if (gap.sourceId && (gap.sourceId === orderId || allocIds.has(gap.sourceId))) {
            hasScopedConflict = true;
            break;
          }
          if (!gap.sourceId) {
            const gA = Date.parse(gap.startAt);
            const gB = Date.parse(gap.endAt);
            if (gA < maxR && gB > minP) {
              hasScopedConflict = true;
              break;
            }
          }
        }
        if (!hasScopedConflict) {
          for (const conf of conflictsByMember.get(mKey) ?? []) {
            const cA = Date.parse(conf.startAt);
            const cB = Date.parse(conf.endAt);
            if (cA < maxR && cB > minP) {
              hasScopedConflict = true;
              break;
            }
          }
        }
      }

      if (presentMemberCount === 0) continue;

      const sweep = collectOrderVersionHoldingIntervals({
        versionMembers: v.version.members,
        handoversByMember: versionHandoversByMember,
        registeredByMember,
        versionStartMs: v.effectiveFromMs,
        versionEndMs: v.effectiveToMs,
        cutoffMs: rangeCutoffMs,
      });
      const firstCoHeldMs = sweep.coHeldIntervals.length ? sweep.coHeldIntervals[0].startMs : null;
      const evalObj: OrderVersionEval = {
        revision: v.version.revision,
        coHeldIntervals: sweep.coHeldIntervals,
        anyHeldIntervals: sweep.anyHeldIntervals,
        firstCoHeldMs,
        sameBatchCoHeld: sweep.sameBatchCoHeld,
        registeredBelowReq: sweep.registeredBelowReq,
        presentMemberCount,
        requiredMemberCount: v.version.members.length,
        sufficientCumulativeCount,
        hasScopedConflict,
      };
      revMap.set(v.version.revision, evalObj);

      const vStats = versionOrderSets.get(v.version.revision)!;
      const clippedCoHeld = overlapMillis(sweep.coHeldIntervals, rangeStartMs, rangeCutoffMs);
      const clippedAnyHeld = overlapMillis(sweep.anyHeldIntervals, rangeStartMs, rangeCutoffMs);
      const clippedQtyHeld = overlapQuantityMillis(sweep.anyHeldIntervals, rangeStartMs, rangeCutoffMs);
      vStats.distinctOrders.add(orderId);
      vStats.anyHeldMillis += clippedAnyHeld;
      vStats.qtyHeldMillis += clippedQtyHeld;
      if (hasScopedConflict || Boolean(orders.get(orderId)?.issues.some(iss => iss !== "allocation_reversed"))) {
        vStats.hasGapOrConflict = true;
        vStats.incompleteOrders.add(orderId);
      } else if (clippedCoHeld > 0n) {
        vStats.coHeldOrders.add(orderId);
        vStats.coHeldMillis += clippedCoHeld;
      } else if (presentMemberCount === v.version.members.length && v.version.members.length > 1 && sufficientCumulativeCount === v.version.members.length) {
        vStats.neverCoHeldOrders.add(orderId);
      } else if (presentMemberCount > 1) {
        vStats.partialOrders.add(orderId);
      } else {
        vStats.soloOrders.add(orderId);
      }
    }
  }

  // 全期去重累加器
  const periodDistinctOrders = new Set<string>();
  const periodNewPickupOrders = new Set<string>();
  const periodUniqueBatches = new Set<string>();
  const periodUniqueAllocs = new Set<string>();
  const periodOpeningOrders = new Set<string>();
  let periodOpeningQty = 0;
  const periodFullReturnOrders = new Set<string>();
  const periodPartialReturnOrders = new Set<string>();
  const periodExchangedOrders = new Set<string>();
  const periodEndingOpenOrders = new Set<string>();
  let periodEndingOpenQty = 0;
  const periodFirstCoHeldOrders = new Set<string>();
  const periodCoHeldOrders = new Set<string>();
  let periodCoHeldMillis = 0n;
  let periodAnyMemberHeldMillis = 0n;
  let periodMemberQuantityHeldMillis = 0n;
  const periodSameBatchOrders = new Set<string>();
  const periodMultiPickupOrders = new Set<string>();
  const periodNeverCoHeldOrders = new Set<string>();
  const periodSoloOrders = new Set<string>();
  const periodPartialMembersOrders = new Set<string>();
  const periodInsufficientQtyOrders = new Set<string>();
  const periodIncompleteOrders = new Set<string>();
  const periodAllFinancialOrders = new Set<string>();

  for (const m of months) {
    const mStartMs = Date.parse(m.startAt);
    const mEndMs = Date.parse(m.endAt);
    const mCutoffMs = Math.min(mEndMs, effectiveObservedMs);
    for (const oid of m.financialOrderIds) periodAllFinancialOrders.add(oid);

    if (mStartMs >= mCutoffMs) {
      byMonth.set(m.month, emptyFulfillmentMonth("future_window", ["future_window"], m.financialOrderIds.size));
      continue;
    }

    const activeRevMemberKeys = new Set<string>();
    for (const v of m.activeVersions) {
      for (const vm of v.version.members) activeRevMemberKeys.add(`${vm.source.kind}:${vm.source.id}`);
    }

    const mDistinctOrders = new Set<string>();
    const mNewPickupOrders = new Set<string>();
    const mNewBatches = new Set<string>();
    const mNewAllocs = new Set<string>();
    const mCarryoverOrders = new Set<string>();
    let mOpeningQty = 0;
    let mNewPickedQty = 0;
    let mNewReturnedQty = 0;
    let mEndingOpenQty = 0;
    const mFullReturnOrders = new Set<string>();
    const mPartialReturnOrders = new Set<string>();
    const mExchangedOrders = new Set<string>();
    const mEndingOpenOrders = new Set<string>();
    const mFirstCoHeldOrders = new Set<string>();
    const mCoHeldOrders = new Set<string>();
    let mCoHeldMillis = 0n;
    let mAnyMemberHeldMillis = 0n;
    let mMemberQuantityHeldMillis = 0n;
    const mSameBatchOrders = new Set<string>();
    const mMultiPickupOrders = new Set<string>();
    const mNeverCoHeldOrders = new Set<string>();
    const mSoloOrders = new Set<string>();
    const mPartialMembersOrders = new Set<string>();
    const mInsufficientQtyOrders = new Set<string>();
    const mIncompleteOrders = new Set<string>();
    const mGaps = new Set<string>();
    let mGapCount = 0;

    for (const mKey of activeRevMemberKeys) {
      for (const gap of gapsByMember.get(mKey) ?? []) {
        const gA = Date.parse(gap.startAt);
        const gB = Date.parse(gap.endAt);
        if (gA < mCutoffMs && gB > mStartMs) {
          mGaps.add(gap.reason);
          mGapCount += 1;
        }
      }
      for (const conf of conflictsByMember.get(mKey) ?? []) {
        const cA = Date.parse(conf.startAt);
        const cB = Date.parse(conf.endAt);
        if (cA < mCutoffMs && cB > mStartMs) {
          mGaps.add("overlapping_rent");
          mGapCount += 1;
        }
      }
    }

    for (const [orderId, memberMap] of handoversByOrder) {
      let orderActiveInMonth = false;
      let orderOpeningQty = 0;
      let orderNewPickedQty = 0;
      let orderNewReturnedQty = 0;
      let orderEndingOpenQty = 0;
      let orderHadNewPickup = false;
      let orderHadCarryover = false;
      let orderHadReturnInMonth = false;
      let orderHadPartialReturn = false;
      let orderHadExchangeInMonth = false;

      // 覆盖当月在组成员及换出前已领仍延续跨月的旧成员：仅计入领取时刻属于组合有效成员的记录，保证上月期末 === 下月期初。
      for (const [mKey, rows] of memberMap) {
        if (!memberEffectiveRanges.has(mKey)) continue;
        const splitsBySrc = new Map<string, AccountingRentalHandover[]>();
        for (const row of rows) {
          const pMs = Date.parse(row.pickup.pickedUpAt);
          if (!Number.isFinite(pMs) || pMs >= mCutoffMs) continue;
          if (closedAtMs !== null && pMs >= closedAtMs) continue;
          if (!wasMemberInCompositionAt(mKey, pMs)) continue;

          const rMs = row.returned ? Date.parse(row.returned.occurredAt) : null;
          const effRMs = rMs !== null && Number.isFinite(rMs) && rMs <= mCutoffMs ? rMs : mCutoffMs;
          // 跳过 0ms 无效区间，保证 opening + newPicked === newReturned + endingOpen 严格守恒
          if (effRMs <= pMs) continue;

          const returnedBeforeStart = rMs !== null && Number.isFinite(rMs) && rMs <= mStartMs;
          const returnedInMonth = rMs !== null && Number.isFinite(rMs) && (pMs >= mStartMs ? rMs >= mStartMs : rMs > mStartMs) && rMs <= mCutoffMs;
          const openAtCutoff = rMs === null || !Number.isFinite(rMs) || rMs > mCutoffMs;

          if (returnedBeforeStart) continue;

          orderActiveInMonth = true;
          const list = splitsBySrc.get(row.pickup.sourceAllocationId) ?? [];
          list.push(row);
          splitsBySrc.set(row.pickup.sourceAllocationId, list);

          if (pMs < mStartMs) {
            orderHadCarryover = true;
            orderOpeningQty += row.quantity;
          } else {
            orderHadNewPickup = true;
            orderNewPickedQty += row.quantity;
            mNewBatches.add(row.pickup.batchId);
            mNewAllocs.add(row.pickup.sourceAllocationId);
            periodUniqueBatches.add(row.pickup.batchId);
            periodUniqueAllocs.add(row.pickup.sourceAllocationId);
          }
          if (returnedInMonth) {
            orderHadReturnInMonth = true;
            orderNewReturnedQty += row.quantity;
          }
          if (openAtCutoff) {
            orderEndingOpenQty += row.quantity;
          }
          if (row.exchangeIn) {
            const exMs = Date.parse(row.exchangeIn.occurredAt);
            if (Number.isFinite(exMs) && exMs >= mStartMs && exMs < mCutoffMs) orderHadExchangeInMonth = true;
          }
          if (row.exchangeOut) {
            const exMs = Date.parse(row.exchangeOut.occurredAt);
            if (Number.isFinite(exMs) && exMs >= mStartMs && exMs < mCutoffMs) orderHadExchangeInMonth = true;
          }
        }
        for (const splits of splitsBySrc.values()) {
          if (splits.length > 1) {
            const retTimes = splits
              .map(s => (s.returned ? Date.parse(s.returned.occurredAt) : null))
              .filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms <= mCutoffMs);
            const openCnt = splits.length - retTimes.length;
            if ((retTimes.length > 0 && openCnt > 0) || new Set(retTimes).size > 1) {
              orderHadPartialReturn = true;
            }
          }
        }
      }

      if (!orderActiveInMonth) continue;

      mDistinctOrders.add(orderId);
      periodDistinctOrders.add(orderId);
      if (orderHadNewPickup) {
        mNewPickupOrders.add(orderId);
        periodNewPickupOrders.add(orderId);
      }
      if (orderHadCarryover) mCarryoverOrders.add(orderId);
      mOpeningQty += orderOpeningQty;
      mNewPickedQty += orderNewPickedQty;
      mNewReturnedQty += orderNewReturnedQty;
      mEndingOpenQty += orderEndingOpenQty;
      if (orderEndingOpenQty > 0) mEndingOpenOrders.add(orderId);
      if (orderHadReturnInMonth) {
        if (orderEndingOpenQty === 0) {
          mFullReturnOrders.add(orderId);
          periodFullReturnOrders.add(orderId);
        } else {
          mPartialReturnOrders.add(orderId);
          periodPartialReturnOrders.add(orderId);
        }
      } else if (orderHadPartialReturn) {
        mPartialReturnOrders.add(orderId);
        periodPartialReturnOrders.add(orderId);
      }
      if (orderHadExchangeInMonth) {
        mExchangedOrders.add(orderId);
        periodExchangedOrders.add(orderId);
      }

      const revMap = orderVersionEvals.get(orderId);
      let orderCoHeldInMonth = 0n;
      let orderAnyHeldInMonth = 0n;
      let orderQtyHeldInMonth = 0n;
      let orderFirstCoHeldInMonth = false;
      let orderSameBatch = false;
      let orderMultiBatch = false;
      let orderNeverCoHeld = false;
      let orderInsuffQty = false;
      let orderPartialMembers = false;
      let orderSolo = false;
      let orderIncomplete = Boolean(orders.get(orderId)?.issues.some(iss => iss !== "allocation_reversed"));

      for (const v of m.activeVersions) {
        const ev = revMap?.get(v.version.revision);
        if (!ev) continue;
        const coDur = overlapMillis(ev.coHeldIntervals, mStartMs, mCutoffMs);
        const anyDur = overlapMillis(ev.anyHeldIntervals, mStartMs, mCutoffMs);
        const qtyDur = overlapQuantityMillis(ev.anyHeldIntervals, mStartMs, mCutoffMs);
        orderCoHeldInMonth += coDur;
        orderAnyHeldInMonth += anyDur;
        orderQtyHeldInMonth += qtyDur;
        if (ev.firstCoHeldMs !== null && ev.firstCoHeldMs >= mStartMs && ev.firstCoHeldMs < mCutoffMs) {
          orderFirstCoHeldInMonth = true;
        }
        if (ev.hasScopedConflict) orderIncomplete = true;
        if (coDur > 0n) {
          if (ev.sameBatchCoHeld) orderSameBatch = true;
          else orderMultiBatch = true;
        } else if (ev.presentMemberCount === ev.requiredMemberCount && ev.requiredMemberCount > 1) {
          if (ev.registeredBelowReq || ev.sufficientCumulativeCount < ev.requiredMemberCount) orderInsuffQty = true;
          else orderNeverCoHeld = true;
        } else if (ev.presentMemberCount > 1) {
          orderPartialMembers = true;
        } else if (ev.presentMemberCount === 1) {
          orderSolo = true;
        }
      }

      mCoHeldMillis += orderCoHeldInMonth;
      mAnyMemberHeldMillis += orderAnyHeldInMonth;
      mMemberQuantityHeldMillis += orderQtyHeldInMonth;
      periodCoHeldMillis += orderCoHeldInMonth;
      periodAnyMemberHeldMillis += orderAnyHeldInMonth;
      periodMemberQuantityHeldMillis += orderQtyHeldInMonth;

      if (orderFirstCoHeldInMonth) {
        mFirstCoHeldOrders.add(orderId);
        periodFirstCoHeldOrders.add(orderId);
      }
      if (orderIncomplete) {
        mIncompleteOrders.add(orderId);
        periodIncompleteOrders.add(orderId);
      } else if (orderCoHeldInMonth > 0n) {
        mCoHeldOrders.add(orderId);
        periodCoHeldOrders.add(orderId);
        if (orderSameBatch) {
          mSameBatchOrders.add(orderId);
          periodSameBatchOrders.add(orderId);
        } else if (orderMultiBatch) {
          mMultiPickupOrders.add(orderId);
          periodMultiPickupOrders.add(orderId);
        }
      } else if (orderInsuffQty) {
        mInsufficientQtyOrders.add(orderId);
        periodInsufficientQtyOrders.add(orderId);
      } else if (orderNeverCoHeld) {
        mNeverCoHeldOrders.add(orderId);
        periodNeverCoHeldOrders.add(orderId);
      } else if (orderPartialMembers) {
        mPartialMembersOrders.add(orderId);
        periodPartialMembersOrders.add(orderId);
      } else if (orderSolo) {
        mSoloOrders.add(orderId);
        periodSoloOrders.add(orderId);
      }
    }

    let cashOnlyCount = 0;
    for (const oid of m.financialOrderIds) {
      if (!mDistinctOrders.has(oid)) cashOnlyCount += 1;
    }

    const monthHoldingStatus: CompositionHoldingEvidenceStatus =
      mGapCount > 0 || mIncompleteOrders.size > 0 ? "partial" : "verified";

    byMonth.set(m.month, {
      handoverStatus: "loaded",
      coverageScope,
      distinctRentalOrderCount: mDistinctOrders.size,
      newPickupOrderCount: mNewPickupOrders.size,
      newPickupBatchCount: mNewBatches.size,
      newPickupAllocationCount: mNewAllocs.size,
      carryoverActiveOrderCount: mCarryoverOrders.size,
      openingCarryoverQuantity: mOpeningQty,
      newPickedUpQuantity: mNewPickedQty,
      fullReturnOrderCount: mFullReturnOrders.size,
      partialReturnOrderCount: mPartialReturnOrders.size,
      newReturnedQuantity: mNewReturnedQty,
      exchangedOrderCount: mExchangedOrders.size,
      endingOpenOrderCount: mEndingOpenOrders.size,
      endingOpenQuantity: mEndingOpenQty,
      firstCoHeldInMonthOrderCount: mFirstCoHeldOrders.size,
      coHeldOrderCount: mCoHeldOrders.size,
      coHeldDurationMillis: mCoHeldMillis.toString(),
      anyMemberHeldDurationMillis: mAnyMemberHeldMillis.toString(),
      memberQuantityHeldDurationMillis: mMemberQuantityHeldMillis.toString(),
      holdingEvidenceStatus: monthHoldingStatus,
      samePickupBatchCoHeldCount: mSameBatchOrders.size,
      multiPickupCoHeldCount: mMultiPickupOrders.size,
      cumulativeNeverCoHeldCount: mNeverCoHeldOrders.size,
      soloMemberRentalCount: mSoloOrders.size,
      partialMembersSameOrderCount: mPartialMembersOrders.size,
      insufficientQtyOrderCount: mInsufficientQtyOrders.size,
      incompleteEvidenceOrderCount: mIncompleteOrders.size,
      cashOnlyHistoricalOrderCount: cashOnlyCount,
      handoverGapCount: mGapCount,
      gaps: [...mGaps].sort(),
    });
  }

  // 全期期初（rangeStartMs）与期末（rangeCutoffMs）在租订单与件数（严格沿用同一领取归属约束，确保与首月期初/末月期末勾稽）
  for (const [orderId, memberMap] of handoversByOrder) {
    let openStart = 0;
    let openEnd = 0;
    for (const [mKey, rows] of memberMap) {
      if (!memberEffectiveRanges.has(mKey)) continue;
      for (const row of rows) {
        const pMs = Date.parse(row.pickup.pickedUpAt);
        if (!Number.isFinite(pMs)) continue;
        if (closedAtMs !== null && pMs >= closedAtMs) continue;
        if (!wasMemberInCompositionAt(mKey, pMs)) continue;
        const rMs = row.returned ? Date.parse(row.returned.occurredAt) : null;
        if (rMs !== null && Number.isFinite(rMs) && rMs <= pMs) continue;
        if (pMs < rangeStartMs && (rMs === null || !Number.isFinite(rMs) || rMs > rangeStartMs)) {
          openStart += row.quantity;
        }
        if (pMs < rangeCutoffMs && (rMs === null || !Number.isFinite(rMs) || rMs > rangeCutoffMs)) {
          openEnd += row.quantity;
        }
      }
    }
    if (openStart > 0) {
      periodOpeningOrders.add(orderId);
      periodOpeningQty += openStart;
    }
    if (openEnd > 0) {
      periodEndingOpenOrders.add(orderId);
      periodEndingOpenQty += openEnd;
    }
  }

  let periodCashOnlyCount = 0;
  for (const oid of periodAllFinancialOrders) {
    if (!periodDistinctOrders.has(oid)) periodCashOnlyCount += 1;
  }

  const versionContributions: CompositionTrendVersionFulfillmentContribution[] = [];
  for (const v of nonCloseVersions) {
    const st = versionOrderSets.get(v.version.revision)!;
    const revGapsExist = st.hasGapOrConflict || v.version.members.some(vm => {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      return (gapsByMember.get(mKey) ?? []).some(g => Date.parse(g.startAt) < Math.min(v.effectiveToMs, rangeCutoffMs) && Date.parse(g.endAt) > Math.max(v.effectiveFromMs, rangeStartMs));
    });
    const revSummary = {
      handoverStatus: "loaded" as const,
      holdingEvidenceStatus: (revGapsExist ? "partial" : "verified") as CompositionHoldingEvidenceStatus,
      distinctRentalOrderCount: st.distinctOrders.size,
      coHeldOrderCount: st.coHeldOrders.size,
      coHeldDurationMillis: st.coHeldMillis.toString(),
      anyMemberHeldDurationMillis: st.anyHeldMillis.toString(),
      memberQuantityHeldDurationMillis: st.qtyHeldMillis.toString(),
      soloRentalOrderCount: st.soloOrders.size,
      partialMembersOrderCount: st.partialOrders.size,
      cumulativeNeverCoHeldCount: st.neverCoHeldOrders.size,
      incompleteEvidenceOrderCount: st.incompleteOrders.size,
    };
    byRevision.set(v.version.revision, revSummary);
    if (v.effectiveToMs > rangeStartMs && v.effectiveFromMs < rangeEndMs) {
      versionContributions.push({
        revision: v.version.revision,
        label: v.version.label,
        effectiveFrom: v.version.effectiveFrom,
        effectiveTo: Number.isFinite(v.effectiveToMs) ? new Date(v.effectiveToMs).toISOString() : null,
        distinctRentalOrderCount: st.distinctOrders.size,
        coHeldOrderCount: st.coHeldOrders.size,
        coHeldDurationMillis: st.coHeldMillis.toString(),
        anyMemberHeldDurationMillis: st.anyHeldMillis.toString(),
        memberQuantityHeldDurationMillis: st.qtyHeldMillis.toString(),
        soloRentalOrderCount: st.soloOrders.size,
        partialMembersOrderCount: st.partialOrders.size,
        incompleteEvidenceOrderCount: st.incompleteOrders.size,
      });
    }
  }

  const periodHoldingStatus: CompositionHoldingEvidenceStatus =
    totalHandoverGapCount > 0 || periodIncompleteOrders.size > 0 ? "partial" : "verified";

  return {
    byMonth,
    byRevision,
    summary: {
      handoverStatus: "loaded",
      coverageScope,
      handoverWindow,
      periodDistinctRentalOrderCount: periodDistinctOrders.size,
      periodNewPickupOrderCount: periodNewPickupOrders.size,
      periodUniquePickupBatchCount: periodUniqueBatches.size,
      periodUniquePickupAllocationCount: periodUniqueAllocs.size,
      openingCarryoverOrderCount: periodOpeningOrders.size,
      openingCarryoverQuantity: periodOpeningQty,
      periodFullReturnOrderCount: periodFullReturnOrders.size,
      periodPartialReturnOrderCount: periodPartialReturnOrders.size,
      periodExchangedOrderCount: periodExchangedOrders.size,
      endingOpenOrderCount: periodEndingOpenOrders.size,
      endingOpenQuantity: periodEndingOpenQty,
      periodFirstCoHeldOrderCount: periodFirstCoHeldOrders.size,
      periodCoHeldOrderCount: periodCoHeldOrders.size,
      periodCoHeldDurationMillis: periodCoHeldMillis.toString(),
      periodAnyMemberHeldDurationMillis: periodAnyMemberHeldMillis.toString(),
      periodMemberQuantityHeldDurationMillis: periodMemberQuantityHeldMillis.toString(),
      holdingEvidenceStatus: periodHoldingStatus,
      periodSameBatchCoHeldCount: periodSameBatchOrders.size,
      periodMultiPickupCoHeldCount: periodMultiPickupOrders.size,
      periodCumulativeNeverCoHeldCount: periodNeverCoHeldOrders.size,
      periodSoloRentalCount: periodSoloOrders.size,
      periodPartialMembersCount: periodPartialMembersOrders.size,
      periodInsufficientQtyCount: periodInsufficientQtyOrders.size,
      periodIncompleteEvidenceCount: periodIncompleteOrders.size,
      periodCashOnlyHistoricalOrderCount: periodCashOnlyCount,
      versionContributions,
      handoverGapCount: totalHandoverGapCount,
      gaps: [...globalGaps].sort(),
      dedupeNote: TREND_DEDUPE_NOTE,
    },
  };
}
