/**
 * 固定组合实际履约、四范围半开共同持有扫描与成员独立出租分析纯领域模块（REX-ALC-01 / 04 / 06）。
 * 严格遵循原件时间关系、历史时点与财务边界：
 * 1. 四范围区分：显式区分订单完整履约期间、组合版本有效期间、查询营业月与观察截止时点，
 *    标注覆盖范围（full_order_covered / version_window_covered / month_window_only / handover_unavailable），
 *    仅读取单月交接时绝不推断订单此前从未共持或重复计入“本月首次形成共持”；
 * 2. 历史截止时点严苛裁剪：归还、部分归还、换货与期末仍在租件数均按 cutoffMs = min(monthEnd, observedAt) 精确还原，
 *    1 月 30 日领 / 2 月 3 日还时，1 月末严格显示仍在租且无归还，2 月显示期初延续与归还，3 月退款仅作资金变化不增出租次数；
 * 3. 缺口与冲突精准归属：优先按 (orderId, allocationId, 重叠区间) 定位交接缺口与超量冲突，
 *    防止同成员某一笔坏单误伤其他独立订单；缺少租金确认不否定已证实物持有；
 * 4. 数量批次实物与财务分离：部分数量入组标记 partialLotFinancialUnassigned，不抹除可证明的实物交接、在册余量与持有数量，
 *    同时保持财务金额待归属不按数量比例猜分；
 * 5. 高性能游标扫描：sweepOrderConcurrentHolding 使用排序游标推进分段在册余量，消除每段线性重扫。
 */
import type { AssetAccounting } from "./asset-accounting";
import type { AssetPeriodEntry, AssetPeriodMetric } from "./asset-accounting-period";
import type { ASSET_REPORT_BASES } from "./asset-accounting-report";
import { businessDateKey } from "./business-day";
import type { FixedComposition, FixedCompositionEvent } from "./fixed-compositions";
import { sumMoney } from "./money";
import type { AccountingRentalHandover, AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import { buildSplitKitContribution } from "./composition-comparison";
import type {
  CompositionAccountingMember,
  CompositionAttributionRow,
  CompositionFulfillmentClassification,
  CompositionFulfillmentCoverageScope,
  CompositionFulfillmentMemberSummary,
  CompositionFulfillmentOrder,
  CompositionFulfillmentOrderMember,
  CompositionFulfillmentSummary,
  CompositionHoldingEvidenceStatus,
  CompositionMemberHandoverStatus,
  CompositionOrderAttributionCoverage,
  CompositionOrderMemberTaxBasisBreakdown,
  CompositionOrderMonthEventType,
  CompositionTaxBasis,
  CompositionUnassignedMetricBucket,
  CompositionWholeKitProofStatus,
} from "./composition-accounting";

export type CompositionHandoverLoadStatus =
  | "loaded"
  | "not_requested"
  | "forbidden"
  | "read_limit"
  | "future_window";

const LIMITATION_MESSAGES: Record<CompositionWholeKitProofStatus, string> = {
  proven_zero_no_matching_orders:
    "本期原始出租交接凭据已完整读取，且无包含全部成员的同单交付记录，可确认本期整套实物交付为 0 次。",
  composition_identity_not_recorded:
    "已读取原领取批号、交接数量、归还、换货与在册余量凭据；当前履约原件尚未登记固定组合身份，同批足量共同持有仅作为真实持有事实，尚不能直接认定为明确组合身份的整套交付。",
  handover_evidence_incomplete:
    "部分成员存在原始交接记录缺口、超量冲突或部分批次无逐件映射，暂无法完整证明整套实物交付次数。",
  handover_access_restricted:
    "当前身份缺少原始订单或资产交接读取权限，未能读取实物领取与归还凭据，仅按已授权经营份额核对。",
  handover_read_limit_exceeded:
    "本期关联原始履约记录超出单次批量读取上限，请缩小查询范围后核对实物交接凭据。",
  future_window:
    "所选营业月尚未进入可观察时段，暂无已发生的实物交接记录。",
};

const CROSS_MONTH_DEDUPE_NOTE =
  "跨月汇总时原订单数、业务领取批号（batchId）与分配领取来源（sourceAllocationId）均不能直接将各月数字相加；本月仅发生收退款、核减或冲回的历史单已单独列示，不计入本月出租次数。";

function sumNullable(values: readonly number[]): number | null {
  return values.length ? sumMoney([...values]) : null;
}

function monthOfIso(iso: string, timeZone: string): string | null {
  if (!Number.isFinite(Date.parse(iso))) return null;
  return businessDateKey(iso, timeZone).slice(0, 7);
}

/** 精确重放至首次现金覆盖当日，保留当时真实投入与累计净回收，避免后续退款篡改历史首次回本事实。 */
export function paybackSnapshotAtFirstCovered(
  rows: readonly AssetPeriodEntry[],
  zone: string,
): { date: string; investment: number; netReturned: number } | null {
  const events = new Map<number, { invested: number; returned: number }>();
  for (const row of rows) {
    const sign = row.metric === "received" || row.metric === "disposal"
      ? 1
      : ["refunded", "voided", "expensePaid"].includes(row.metric)
        ? -1
        : 0;
    if (!sign && row.metric !== "capitalPaid") continue;
    const instant = Date.parse(row.occurredAt);
    if (!Number.isFinite(instant)) return null;
    const totals = events.get(instant) ?? { invested: 0, returned: 0 };
    if (sign) totals.returned = sumMoney([totals.returned, sign * row.amount]);
    else totals.invested = sumMoney([totals.invested, row.amount]);
    events.set(instant, totals);
  }
  let investment = 0;
  let netReturned = 0;
  for (const [at, event] of [...events].sort(([a], [b]) => a - b)) {
    investment = sumMoney([investment, event.invested]);
    netReturned = sumMoney([netReturned, event.returned]);
    if (investment < 0) return null;
    if (investment > 0 && netReturned >= investment) {
      return {
        date: businessDateKey(new Date(at).toISOString(), zone),
        investment,
        netReturned,
      };
    }
  }
  return null;
}

function resolveRevisionAt(history: readonly FixedCompositionEvent[], atMs: number): number | null {
  for (let i = 0; i < history.length; i++) {
    const ev = history[i];
    if (ev.action === "close") continue;
    const start = Date.parse(ev.after.effectiveFrom);
    const next = history[i + 1];
    const end = next ? Date.parse(next.after.recordedAt) : Infinity;
    if (atMs >= start && atMs < end) return ev.after.revision;
  }
  return null;
}

function registeredAtInstant(
  segs: ReadonlyArray<{ startMs: number; endMs: number; quantity: number }> | undefined,
  instantMs: number,
): number | null {
  if (!segs || !segs.length) return null;
  for (const seg of segs) {
    if (seg.startMs <= instantMs && instantMs < seg.endMs) return seg.quantity;
  }
  return null;
}

/**
 * 在单一订单内沿所有版本成员的真实交接区间执行排序游标半开事件扫描：
 * - 同一毫秒发生的全部领取、归还、换货数量增减先合并，再判定随后的正时长半开区间 [t_k, t_{k+1})；
 * - 所有归还严格按 observationEndMs（历史观察截止）裁剪，严禁将未来月归还提前截断历史月持有；
 * - 分别输出全观察窗、当前版本有效窗与当月窗口三层足量共同持有时长与首次共持起时；
 * - 分别输出版本内峰值持有量与当月峰值持有量，绝不把版本外峰值计入本版本；
 * - 分段在册余量采用按成员排序游标 O(T + R) 线性推进，消除每段重扫。
 */
function sweepOrderConcurrentHolding(input: {
  versionMembers: FixedComposition["members"];
  handoversByMember: ReadonlyMap<string, readonly AccountingRentalHandover[]>;
  registeredByMember: ReadonlyMap<string, ReadonlyArray<{ startMs: number; endMs: number; quantity: number }>>;
  versionStartMs: number;
  versionEndMs: number;
  monthStartMs: number;
  monthEndMs: number;
  observationEndMs: number;
}): {
  coHeldFullQtyMillisObserved: bigint;
  coHeldFullQtyMillisInVersion: bigint;
  coHeldFullQtyMillisInMonth: bigint;
  anyMemberHeldMillisObserved: bigint;
  anyMemberHeldMillisInVersion: bigint;
  anyMemberHeldMillisInMonth: bigint;
  memberQuantityHeldMillisInVersion: bigint;
  memberQuantityHeldMillisInMonth: bigint;
  observedFirstCoHeldAt: string | null;
  versionFirstCoHeldAt: string | null;
  monthFirstObservedCoHeldAt: string | null;
  sameBatchCoHeld: boolean;
  versionPeakConcurrentByMember: Map<string, number>;
  monthPeakConcurrentByMember: Map<string, number>;
  registeredBelowReqMembers: Set<string>;
} {
  const {
    versionMembers,
    handoversByMember,
    registeredByMember,
    versionStartMs,
    versionEndMs,
    monthStartMs,
    monthEndMs,
    observationEndMs,
  } = input;

  const effectiveVersionUpperMs = Math.min(versionEndMs, observationEndMs);
  const effectiveMonthUpperMs = Math.min(monthEndMs, observationEndMs);
  const versionPeakConcurrentByMember = new Map<string, number>();
  const monthPeakConcurrentByMember = new Map<string, number>();
  const registeredBelowReqMembers = new Set<string>();
  for (const vm of versionMembers) {
    const k = `${vm.source.kind}:${vm.source.id}`;
    versionPeakConcurrentByMember.set(k, 0);
    monthPeakConcurrentByMember.set(k, 0);
  }

  type Delta = {
    memberDeltas: Map<string, number>;
    batchMemberDeltas: Map<string, Map<string, number>>;
  };
  const timeline = new Map<number, Delta>();
  const ensureDelta = (at: number): Delta => {
    let d = timeline.get(at);
    if (!d) {
      d = { memberDeltas: new Map(), batchMemberDeltas: new Map() };
      timeline.set(at, d);
    }
    return d;
  };
  const addPoint = (at: number, mKey: string, batchId: string, qtyDelta: number) => {
    const d = ensureDelta(at);
    d.memberDeltas.set(mKey, (d.memberDeltas.get(mKey) ?? 0) + qtyDelta);
    let bMap = d.batchMemberDeltas.get(batchId);
    if (!bMap) {
      bMap = new Map();
      d.batchMemberDeltas.set(batchId, bMap);
    }
    bMap.set(mKey, (bMap.get(mKey) ?? 0) + qtyDelta);
  };

  for (const vm of versionMembers) {
    const mKey = `${vm.source.kind}:${vm.source.id}`;
    const rows = handoversByMember.get(mKey) ?? [];
    for (const row of rows) {
      const pMs = Date.parse(row.pickup.pickedUpAt);
      if (!Number.isFinite(pMs) || pMs >= observationEndMs) continue;
      // 严守历史观察截止：归还时间晚于 observationEndMs 时，截至本观察时点仍视作在租。
      const rawRMs = row.returned ? Date.parse(row.returned.occurredAt) : observationEndMs;
      const effRMs = Number.isFinite(rawRMs) && rawRMs <= observationEndMs ? rawRMs : observationEndMs;
      if (effRMs <= pMs) continue;
      addPoint(pMs, mKey, row.pickup.batchId, row.quantity);
      addPoint(effRMs, mKey, row.pickup.batchId, -row.quantity);
    }
    for (const seg of registeredByMember.get(mKey) ?? []) {
      if (Number.isFinite(seg.startMs)) ensureDelta(seg.startMs);
      if (Number.isFinite(seg.endMs)) ensureDelta(seg.endMs);
    }
  }

  if (!timeline.size) {
    return {
      coHeldFullQtyMillisObserved: 0n,
      coHeldFullQtyMillisInVersion: 0n,
      coHeldFullQtyMillisInMonth: 0n,
      anyMemberHeldMillisObserved: 0n,
      anyMemberHeldMillisInVersion: 0n,
      anyMemberHeldMillisInMonth: 0n,
      memberQuantityHeldMillisInVersion: 0n,
      memberQuantityHeldMillisInMonth: 0n,
      observedFirstCoHeldAt: null,
      versionFirstCoHeldAt: null,
      monthFirstObservedCoHeldAt: null,
      sameBatchCoHeld: false,
      versionPeakConcurrentByMember,
      monthPeakConcurrentByMember,
      registeredBelowReqMembers,
    };
  }

  if (Number.isFinite(versionStartMs)) ensureDelta(versionStartMs);
  if (Number.isFinite(effectiveVersionUpperMs)) ensureDelta(effectiveVersionUpperMs);
  ensureDelta(monthStartMs);
  ensureDelta(effectiveMonthUpperMs);

  const sortedTimes = [...timeline.keys()].sort((a, b) => a - b);
  const regCursors = new Map<string, number>();
  for (const vm of versionMembers) regCursors.set(`${vm.source.kind}:${vm.source.id}`, 0);

  const activeQty = new Map<string, number>();
  const activeByBatch = new Map<string, Map<string, number>>();
  let coHeldFullQtyMillisObserved = 0n;
  let coHeldFullQtyMillisInVersion = 0n;
  let coHeldFullQtyMillisInMonth = 0n;
  let anyMemberHeldMillisObserved = 0n;
  let anyMemberHeldMillisInVersion = 0n;
  let anyMemberHeldMillisInMonth = 0n;
  let memberQuantityHeldMillisInVersion = 0n;
  let memberQuantityHeldMillisInMonth = 0n;
  let observedFirstCoHeldAt: string | null = null;
  let versionFirstCoHeldAt: string | null = null;
  let monthFirstObservedCoHeldAt: string | null = null;
  let sameBatchCoHeld = false;

  for (let i = 0; i < sortedTimes.length; i++) {
    const t = sortedTimes[i];
    const delta = timeline.get(t)!;
    // 同一毫秒的全部数量变化先合并生效，再判断随后正时长区间 [t, nextT)
    for (const [mKey, dq] of delta.memberDeltas) {
      activeQty.set(mKey, (activeQty.get(mKey) ?? 0) + dq);
    }
    for (const [batchId, bDelta] of delta.batchMemberDeltas) {
      let bMap = activeByBatch.get(batchId);
      if (!bMap) {
        bMap = new Map();
        activeByBatch.set(batchId, bMap);
      }
      for (const [mKey, dq] of bDelta) {
        const next = (bMap.get(mKey) ?? 0) + dq;
        if (next === 0) bMap.delete(mKey);
        else bMap.set(mKey, next);
      }
      if (!bMap.size) activeByBatch.delete(batchId);
    }

    if (i + 1 >= sortedTimes.length) break;
    const nextT = sortedTimes[i + 1];
    if (nextT <= t) continue;

    const inVersion = t >= versionStartMs && nextT <= effectiveVersionUpperMs;
    const inMonth = t >= monthStartMs && nextT <= effectiveMonthUpperMs;
    const dur = BigInt(nextT - t);

    // 沿真实交接事件累计任一成员持有并集时长（totalHeldQty > 0，排除全还再领空档，多成员重叠不重复计订单时长）与成员件时（Σ qty × dur）
    let totalHeldQty = 0;
    for (const vm of versionMembers) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const cur = activeQty.get(mKey) ?? 0;
      if (cur > 0) totalHeldQty += cur;
      if (inVersion && cur > (versionPeakConcurrentByMember.get(mKey) ?? 0)) {
        versionPeakConcurrentByMember.set(mKey, cur);
      }
      if (inMonth && cur > (monthPeakConcurrentByMember.get(mKey) ?? 0)) {
        monthPeakConcurrentByMember.set(mKey, cur);
      }
    }
    if (totalHeldQty > 0) {
      anyMemberHeldMillisObserved += dur;
      if (inVersion) {
        anyMemberHeldMillisInVersion += dur;
        memberQuantityHeldMillisInVersion += dur * BigInt(totalHeldQty);
      }
      if (inMonth && inVersion) {
        anyMemberHeldMillisInMonth += dur;
        memberQuantityHeldMillisInMonth += dur * BigInt(totalHeldQty);
      }
    }

    let allMembersSufficientHeld = versionMembers.length > 1;
    for (const vm of versionMembers) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const segs = registeredByMember.get(mKey);
      if (segs && segs.length) {
        let cur = regCursors.get(mKey) ?? 0;
        while (cur < segs.length && segs[cur].endMs <= t) cur++;
        regCursors.set(mKey, cur);
        const seg = cur < segs.length ? segs[cur] : undefined;
        if (seg && seg.startMs <= t && seg.endMs >= nextT && seg.quantity < vm.quantity) {
          if (inVersion) registeredBelowReqMembers.add(mKey);
          allMembersSufficientHeld = false;
        }
      }
      if ((activeQty.get(mKey) ?? 0) < vm.quantity) {
        allMembersSufficientHeld = false;
      }
    }

    if (!allMembersSufficientHeld) continue;

    coHeldFullQtyMillisObserved += dur;
    if (observedFirstCoHeldAt === null) observedFirstCoHeldAt = new Date(t).toISOString();

    if (inVersion) {
      coHeldFullQtyMillisInVersion += dur;
      if (versionFirstCoHeldAt === null) versionFirstCoHeldAt = new Date(t).toISOString();
      if (!sameBatchCoHeld) {
        for (const bMap of activeByBatch.values()) {
          const batchCoversAll = versionMembers.every(vm => {
            const mKey = `${vm.source.kind}:${vm.source.id}`;
            return (bMap.get(mKey) ?? 0) >= vm.quantity;
          });
          if (batchCoversAll) {
            sameBatchCoHeld = true;
            break;
          }
        }
      }
    }

    if (inMonth && inVersion) {
      coHeldFullQtyMillisInMonth += dur;
      if (monthFirstObservedCoHeldAt === null) monthFirstObservedCoHeldAt = new Date(t).toISOString();
    }
  }

  return {
    coHeldFullQtyMillisObserved,
    coHeldFullQtyMillisInVersion,
    coHeldFullQtyMillisInMonth,
    anyMemberHeldMillisObserved,
    anyMemberHeldMillisInVersion,
    anyMemberHeldMillisInMonth,
    memberQuantityHeldMillisInVersion,
    memberQuantityHeldMillisInMonth,
    observedFirstCoHeldAt,
    versionFirstCoHeldAt,
    monthFirstObservedCoHeldAt,
    sameBatchCoHeld,
    versionPeakConcurrentByMember,
    monthPeakConcurrentByMember,
    registeredBelowReqMembers,
  };
}

/**
 * 结合原订单正式分期租金、真实资金事件、当月冻结/重算归属明细以及 DEV-2 原始出租交接与分段在册余量，
 * 精确构建固定组合四范围履约、共同持有区间、按单定位缺口与拆套独租经营分析。
 */
export function buildCompositionFulfillment(input: {
  history: readonly FixedCompositionEvent[];
  version: FixedComposition;
  effectiveTo: string | null;
  members: readonly CompositionAccountingMember[];
  orders: ReadonlyMap<string, AssetAccounting>;
  handoversByKey: ReadonlyMap<string, AccountingRentalHandovers>;
  handoverStatus: CompositionHandoverLoadStatus;
  handoverWindow: { startAt: string; endAt: string; asOf: string } | null;
  month: string;
  basis: typeof ASSET_REPORT_BASES[number];
  period: { startAt: string; endAt: string; observedAt: string; timeZone: string };
  historicalCutoffMs: number;
  closedAtMs: number | null;
  attributions: readonly CompositionAttributionRow[];
}): CompositionFulfillmentSummary {
  const {
    history,
    version,
    effectiveTo,
    members,
    orders,
    handoversByKey,
    handoverStatus,
    handoverWindow,
    month,
    basis,
    period,
    historicalCutoffMs,
    closedAtMs,
    attributions,
  } = input;

  const isFrozenBasis = basis === "closed" || basis === "adjusted";
  const monthStartMs = Date.parse(period.startAt);
  const monthEndMs = Date.parse(period.endAt);
  const observationEndMs = Math.min(monthEndMs, Date.parse(period.observedAt));
  const observationCutoffAt = new Date(observationEndMs).toISOString();
  const versionStartMs = Date.parse(version.effectiveFrom);
  const versionEndMs = effectiveTo ? Date.parse(effectiveTo) : Infinity;
  const handoverWinStartMs = handoverWindow ? Date.parse(handoverWindow.startAt) : NaN;
  const handoverWinEndMs = handoverWindow ? Date.parse(handoverWindow.endAt) : NaN;

  const summaryCoverageScope: CompositionFulfillmentCoverageScope =
    handoverStatus !== "loaded" || !handoverWindow || !Number.isFinite(handoverWinStartMs)
      ? "handover_unavailable"
      : handoverWinStartMs <= versionStartMs
        ? "version_window_covered"
        : "month_window_only";

  const memberByTargetKey = new Map<string, CompositionAccountingMember>();
  for (const m of members) {
    memberByTargetKey.set(m.source.kind === "lot" ? `lot:${m.source.id}` : m.source.id, m);
  }

  // 请求内索引 1：按 orderId + memberKey 及原凭证 taxBasis 聚合当月成员已归属/待归属条目（绝不按单成员单一税口径串组！）
  type MonthOrderTaxBucket = {
    taxBasis: CompositionTaxBasis;
    attributedRents: number[];
    attributedRentReductions: number[];
    unassignedRents: number[];
    attributedReceived: number[];
    attributedRefunded: number[];
    attributedVoided: number[];
    unassignedReceived: number[];
    unassignedRefunded: number[];
    unassignedVoided: number[];
    unassignedBuckets: Map<string, {
      metric: AssetPeriodMetric;
      currency: string | null;
      taxBasis: CompositionTaxBasis;
      reason: string;
      count: number;
      amounts: number[];
    }>;
  };
  const monthMemberOrderEntries = new Map<string, {
    attributedRents: number[];
    attributedRentReductions: number[];
    unassignedRents: number[];
    attributedReceived: number[];
    attributedRefunded: number[];
    attributedVoided: number[];
    unassignedReceived: number[];
    unassignedRefunded: number[];
    unassignedVoided: number[];
    byTaxBasis: Map<CompositionTaxBasis, MonthOrderTaxBucket>;
  }>();
  const ensureMonthBucket = (key: string) => {
    let b = monthMemberOrderEntries.get(key);
    if (!b) {
      b = {
        attributedRents: [],
        attributedRentReductions: [],
        unassignedRents: [],
        attributedReceived: [],
        attributedRefunded: [],
        attributedVoided: [],
        unassignedReceived: [],
        unassignedRefunded: [],
        unassignedVoided: [],
        byTaxBasis: new Map(),
      };
      monthMemberOrderEntries.set(key, b);
    }
    return b;
  };
  const ensureMonthTaxBucket = (
    parent: ReturnType<typeof ensureMonthBucket>,
    taxBasis: CompositionTaxBasis,
  ): MonthOrderTaxBucket => {
    let tb = parent.byTaxBasis.get(taxBasis);
    if (!tb) {
      tb = {
        taxBasis,
        attributedRents: [],
        attributedRentReductions: [],
        unassignedRents: [],
        attributedReceived: [],
        attributedRefunded: [],
        attributedVoided: [],
        unassignedReceived: [],
        unassignedRefunded: [],
        unassignedVoided: [],
        unassignedBuckets: new Map(),
      };
      parent.byTaxBasis.set(taxBasis, tb);
    }
    return tb;
  };
  for (const m of members) {
    const mKey = `${m.source.kind}:${m.source.id}`;
    for (const e of m.entries) {
      if (e.source !== "order") continue;
      const b = ensureMonthBucket(`${e.sourceId}\u0000${mKey}`);
      const tb = ensureMonthTaxBucket(b, e.taxBasis);
      if (e.metric === "rent") {
        b.attributedRents.push(e.amount);
        tb.attributedRents.push(e.amount);
        if (e.key.startsWith('["reduction",')) {
          b.attributedRentReductions.push(e.amount);
          tb.attributedRentReductions.push(e.amount);
        }
      } else if (e.metric === "received") {
        b.attributedReceived.push(e.amount);
        tb.attributedReceived.push(e.amount);
      } else if (e.metric === "refunded") {
        b.attributedRefunded.push(e.amount);
        tb.attributedRefunded.push(e.amount);
      } else if (e.metric === "voided") {
        b.attributedVoided.push(e.amount);
        tb.attributedVoided.push(e.amount);
      }
    }
    for (const u of m.unassigned) {
      if (u.entry.source !== "order") continue;
      const b = ensureMonthBucket(`${u.entry.sourceId}\u0000${mKey}`);
      const tb = ensureMonthTaxBucket(b, u.entry.taxBasis);
      if (u.entry.metric === "rent") {
        b.unassignedRents.push(u.entry.amount);
        tb.unassignedRents.push(u.entry.amount);
      } else if (u.entry.metric === "received") {
        b.unassignedReceived.push(u.entry.amount);
        tb.unassignedReceived.push(u.entry.amount);
      } else if (u.entry.metric === "refunded") {
        b.unassignedRefunded.push(u.entry.amount);
        tb.unassignedRefunded.push(u.entry.amount);
      } else if (u.entry.metric === "voided") {
        b.unassignedVoided.push(u.entry.amount);
        tb.unassignedVoided.push(u.entry.amount);
      }
      const uk = JSON.stringify([u.entry.metric, m.currency ?? "", u.entry.taxBasis, u.reason]);
      const ub = tb.unassignedBuckets.get(uk) ?? {
        metric: u.entry.metric,
        currency: m.currency ?? null,
        taxBasis: u.entry.taxBasis,
        reason: u.reason,
        count: 0,
        amounts: [],
      };
      ub.count += 1;
      ub.amounts.push(u.entry.amount);
      tb.unassignedBuckets.set(uk, ub);
    }
  }

  // 请求内索引 2：按 orderId + memberKey 聚合组合有效期间逐笔归属（待归属按 metric/currency/taxBasis/reason 分桶）
  const windowAttrByOrderMember = new Map<string, {
    attributedRents: number[];
    attributedReceived: number[];
    attributedRefunded: number[];
    attributedVoided: number[];
    unassignedBuckets: Map<string, {
      metric: AssetPeriodMetric;
      currency: string | null;
      taxBasis: CompositionTaxBasis;
      reason: string;
      count: number;
      amounts: number[];
    }>;
    attributedLineCount: number;
    unassignedLineCount: number;
    outsideLineCount: number;
  }>();
  for (const row of attributions) {
    if (!row.orderId) continue;
    const key = `${row.orderId}\u0000${row.memberKind}:${row.memberId}`;
    let b = windowAttrByOrderMember.get(key);
    if (!b) {
      b = {
        attributedRents: [],
        attributedReceived: [],
        attributedRefunded: [],
        attributedVoided: [],
        unassignedBuckets: new Map(),
        attributedLineCount: 0,
        unassignedLineCount: 0,
        outsideLineCount: 0,
      };
      windowAttrByOrderMember.set(key, b);
    }
    if (row.verdict === "attributed") {
      b.attributedLineCount += 1;
      if (row.metric === "rent") b.attributedRents.push(row.originalAmount);
      else if (row.metric === "received") b.attributedReceived.push(row.originalAmount);
      else if (row.metric === "refunded") b.attributedRefunded.push(row.originalAmount);
      else if (row.metric === "voided") b.attributedVoided.push(row.originalAmount);
    } else if (row.verdict === "unassigned") {
      b.unassignedLineCount += 1;
      const reason = row.reason ?? "unassigned";
      const bk = JSON.stringify([row.metric, row.currency ?? "", row.taxBasis, reason]);
      const bucket = b.unassignedBuckets.get(bk) ?? {
        metric: row.metric,
        currency: row.currency,
        taxBasis: row.taxBasis,
        reason,
        count: 0,
        amounts: [],
      };
      bucket.count += 1;
      bucket.amounts.push(row.originalAmount);
      b.unassignedBuckets.set(bk, bucket);
    } else {
      b.outsideLineCount += 1;
    }
  }

  // 请求内索引 3：按 (orderId, memberKey) 索引交接，并保留每个 gap 与 capacityConflict 的原始定位（sourceId / 区间），绝不粗暴按整成员广播！
  const handoversByOrderMember = new Map<string, AccountingRentalHandover[]>();
  const handoverOrderIds = new Set<string>();
  const rawGapsByMember = new Map<string, AccountingRentalHandovers["gaps"]>();
  const rawConflictsByMember = new Map<string, NonNullable<AccountingRentalHandovers["capacityConflicts"]>>();
  const registeredByMember = new Map<string, Array<{ startMs: number; endMs: number; quantity: number }>>();
  const capacityConflictMembers = new Set<string>();
  let totalHandoverGapCount = 0;
  let anyCompositionIdentityNotRecorded = false;

  for (const m of members) {
    const mKey = `${m.source.kind}:${m.source.id}`;
    const ho = handoversByKey.get(mKey);
    if (!ho) continue;
    if (ho.compositionIdentity === "not_recorded") anyCompositionIdentityNotRecorded = true;
    rawGapsByMember.set(mKey, ho.gaps);
    rawConflictsByMember.set(mKey, ho.capacityConflicts ?? []);
    if (ho.capacityConflicts && ho.capacityConflicts.length > 0) {
      capacityConflictMembers.add(mKey);
    }
    totalHandoverGapCount += ho.gaps.length;
    if (ho.registered && ho.registered.length > 0) {
      const sorted = ho.registered
        .map(r => ({ startMs: Date.parse(r.startAt), endMs: Date.parse(r.endAt), quantity: r.quantity }))
        .filter(r => Number.isFinite(r.startMs) && Number.isFinite(r.endMs) && r.endMs > r.startMs)
        .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      registeredByMember.set(mKey, sorted);
    }
    for (const entry of ho.entries) {
      // 严守历史观察截止：晚于 cutoff 的领取绝不泄漏到历史月份
      const pMs = Date.parse(entry.pickup.pickedUpAt);
      if (!Number.isFinite(pMs) || pMs >= observationEndMs) continue;
      handoverOrderIds.add(entry.orderId);
      const key = `${entry.orderId}\u0000${mKey}`;
      const list = handoversByOrderMember.get(key) ?? [];
      list.push(entry);
      handoversByOrderMember.set(key, list);
    }
  }

  /** 精准筛出真正关联本订单/本交接区间的缺口与超量冲突（Scenario G：单笔冲突不误伤同成员其他干净订单）。 */
  const scopeMemberEvidenceForOrder = (
    mKey: string,
    orderId: string,
    hoList: readonly AccountingRentalHandover[],
  ): { scopedGaps: string[]; hasScopedSourceConflict: boolean; hasScopedCapacityConflict: boolean } => {
    const gaps = rawGapsByMember.get(mKey) ?? [];
    const conflicts = rawConflictsByMember.get(mKey) ?? [];
    const allocIds = new Set(hoList.map(r => r.allocationId));
    let spanStart = monthStartMs;
    let spanEnd = observationEndMs;
    if (hoList.length > 0) {
      spanStart = Infinity;
      spanEnd = -Infinity;
      for (const r of hoList) {
        const p = Date.parse(r.pickup.pickedUpAt);
        const rawR = r.returned ? Date.parse(r.returned.occurredAt) : observationEndMs;
        const effR = Number.isFinite(rawR) && rawR <= observationEndMs ? rawR : observationEndMs;
        if (Number.isFinite(p)) spanStart = Math.min(spanStart, p);
        if (Number.isFinite(effR)) spanEnd = Math.max(spanEnd, effR);
      }
      if (!Number.isFinite(spanStart) || !Number.isFinite(spanEnd) || spanEnd <= spanStart) {
        spanStart = monthStartMs;
        spanEnd = observationEndMs;
      }
    }

    const scopedGaps = new Set<string>();
    let hasScopedSourceConflict = false;
    for (const gap of gaps) {
      const gStart = Date.parse(gap.startAt);
      const gEnd = Date.parse(gap.endAt);
      const overlaps = Number.isFinite(gStart) && Number.isFinite(gEnd) && gStart < spanEnd && gEnd > spanStart;
      if (gap.sourceId) {
        if (gap.sourceId === orderId || allocIds.has(gap.sourceId)) {
          scopedGaps.add(gap.reason);
          if (gap.reason === "source_conflict") hasScopedSourceConflict = true;
        }
      } else if (overlaps) {
        scopedGaps.add(gap.reason);
        if (gap.reason === "source_conflict") hasScopedSourceConflict = true;
      }
    }

    let hasScopedCapacityConflict = false;
    for (const conf of conflicts) {
      const cStart = Date.parse(conf.startAt);
      const cEnd = Date.parse(conf.endAt);
      if (Number.isFinite(cStart) && Number.isFinite(cEnd) && cStart < spanEnd && cEnd > spanStart) {
        hasScopedCapacityConflict = true;
        scopedGaps.add("overlapping_rent");
      }
    }

    return {
      scopedGaps: [...scopedGaps].sort(),
      hasScopedSourceConflict,
      hasScopedCapacityConflict,
    };
  };

  const candidateOrderIds = new Set<string>([...orders.keys(), ...handoverOrderIds]);
  const orderRecords: CompositionFulfillmentOrder[] = [];
  const memberStats = new Map<string, {
    member: CompositionAccountingMember;
    samePickupBatchCoHeldCount: number;
    multiPickupCoHeldCount: number;
    cumulativeNeverCoHeldCount: number;
    allCount: number;
    partialCount: number;
    soloCount: number;
    verifiedPhysicalSoloCount: number;
    soloConfirmedRents: number[];
    soloAttributedRents: number[];
    soloUnassignedRents: number[];
    sharedConfirmedRents: number[];
    sharedAttributedRents: number[];
    sharedUnassignedRents: number[];
    windowRents: number[];
    gaps: Set<string>;
  }>();
  for (const m of members) {
    const mKey = `${m.source.kind}:${m.source.id}`;
    const gSet = new Set(m.gaps.filter(g => g !== "no_entries"));
    for (const hg of rawGapsByMember.get(mKey) ?? []) {
      const gStart = Date.parse(hg.startAt);
      const gEnd = Date.parse(hg.endAt);
      if (gStart < observationEndMs && gEnd > monthStartMs) gSet.add(hg.reason);
    }
    if (capacityConflictMembers.has(mKey)) gSet.add("overlapping_rent");
    memberStats.set(mKey, {
      member: m,
      samePickupBatchCoHeldCount: 0,
      multiPickupCoHeldCount: 0,
      cumulativeNeverCoHeldCount: 0,
      allCount: 0,
      partialCount: 0,
      soloCount: 0,
      verifiedPhysicalSoloCount: 0,
      soloConfirmedRents: [],
      soloAttributedRents: [],
      soloUnassignedRents: [],
      sharedConfirmedRents: [],
      sharedAttributedRents: [],
      sharedUnassignedRents: [],
      windowRents: [],
      gaps: gSet,
    });
  }

  let totalCoHeldMillisInMonth = 0n;
  const summaryNewPickupBatches = new Set<string>();
  const summaryNewPickupAllocs = new Set<string>();
  let summaryOpeningQty: number | null = 0;
  let summaryNewPickedQty: number | null = 0;
  let summaryNewReturnedQty: number | null = 0;
  let summaryEndingOpenQty: number | null = 0;

  for (const orderId of candidateOrderIds) {
    const order = orders.get(orderId);
    const memberAgg = new Map<string, {
      member: CompositionAccountingMember;
      originalRents: number[];
      monthRents: number[];
      monthRentReductions: number[];
      monthReceived: number[];
      monthRefunded: number[];
      monthVoided: number[];
      cashTimingUnknown: boolean;
      hasRentOrRentalInMonth: boolean;
      hasCashOrReductionInMonth: boolean;
      hasHandoverActiveInMonth: boolean;
    }>();

    let hasNonCompositionLines = false;
    let hasReduction = false;
    let minFeeStart = Infinity;
    let maxFeeEnd = -Infinity;

    if (order) {
      for (const line of order.lines) {
        const lStart = Date.parse(line.feeStartAt);
        const lEnd = Date.parse(line.feeEndAt);
        const lineRecordedMs = Date.parse(line.recordedAt);
        const lineVisibleAtCutoff = Number.isFinite(lineRecordedMs) && lineRecordedMs <= historicalCutoffMs;
        if (line.reductionCode) hasReduction = true;

        for (const asset of line.assets) {
          const matchedMember = memberByTargetKey.get(asset.assetId);
          if (!matchedMember) {
            hasNonCompositionLines = true;
            continue;
          }
          const mKey = `${matchedMember.source.kind}:${matchedMember.source.id}`;
          let bucket = memberAgg.get(mKey);
          if (!bucket) {
            bucket = {
              member: matchedMember,
              originalRents: [],
              monthRents: [],
              monthRentReductions: [],
              monthReceived: [],
              monthRefunded: [],
              monthVoided: [],
              cashTimingUnknown: false,
              hasRentOrRentalInMonth: false,
              hasCashOrReductionInMonth: false,
              hasHandoverActiveInMonth: false,
            };
            memberAgg.set(mKey, bucket);
          }

          if (lineVisibleAtCutoff) {
            bucket.originalRents.push(asset.amount);
          }

          if (!isFrozenBasis && lineVisibleAtCutoff) {
            if (basis === "recorded") {
              if (line.recordedMonth === month) {
                bucket.monthRents.push(asset.amount);
                if (line.reductionCode) {
                  bucket.monthRentReductions.push(asset.amount);
                  bucket.hasCashOrReductionInMonth = true;
                } else {
                  bucket.hasRentOrRentalInMonth = true;
                }
                if (Number.isFinite(lStart)) minFeeStart = Math.min(minFeeStart, lStart);
                if (Number.isFinite(lEnd)) maxFeeEnd = Math.max(maxFeeEnd, lEnd);
              }
            } else {
              for (const slice of asset.months) {
                if (slice.month !== month) continue;
                bucket.monthRents.push(slice.amount);
                if (line.reductionCode) {
                  bucket.monthRentReductions.push(slice.amount);
                  bucket.hasCashOrReductionInMonth = true;
                } else {
                  bucket.hasRentOrRentalInMonth = true;
                }
                if (Number.isFinite(lStart)) minFeeStart = Math.min(minFeeStart, lStart);
                if (Number.isFinite(lEnd)) maxFeeEnd = Math.max(maxFeeEnd, lEnd);
              }
            }
          }

          if (!isFrozenBasis) {
            if (asset.cashEntries !== null) {
              for (const portion of asset.cashEntries) {
                const occMs = Date.parse(portion.occurredAt);
                const recMs = Date.parse(portion.recordedAt);
                if (!Number.isFinite(occMs) || !Number.isFinite(recMs)) continue;
                if (occMs > historicalCutoffMs || recMs > historicalCutoffMs) continue;
                const targetMonth = basis === "recorded"
                  ? monthOfIso(portion.recordedAt, period.timeZone)
                  : monthOfIso(portion.occurredAt, period.timeZone);
                if (targetMonth !== month) continue;
                bucket.hasCashOrReductionInMonth = true;
                if (portion.metric === "received") bucket.monthReceived.push(portion.amount);
                else if (portion.metric === "refunded") bucket.monthRefunded.push(portion.amount);
                else if (portion.metric === "voided") bucket.monthVoided.push(portion.amount);
              }
            } else if (asset.cash !== null) {
              bucket.cashTimingUnknown = true;
            }
          }
        }
      }
      if (order.pendingLines.length > 0) hasNonCompositionLines = true;
    }

    for (const m of members) {
      const mKey = `${m.source.kind}:${m.source.id}`;
      const mb = monthMemberOrderEntries.get(`${orderId}\u0000${mKey}`);
      const hoList = handoversByOrderMember.get(`${orderId}\u0000${mKey}`) ?? [];
      const hasFrozenRent = Boolean(mb && (mb.attributedRents.length || mb.unassignedRents.length));
      const hasFrozenCash = Boolean(
        mb && (
          mb.attributedReceived.length || mb.attributedRefunded.length || mb.attributedVoided.length
          || mb.unassignedReceived.length || mb.unassignedRefunded.length || mb.unassignedVoided.length
        ),
      );
      // 严守历史裁剪：交接记录仅当领取早于 observationEndMs 且归还晚于 monthStartMs（或未归还）时才与本月相交
      const hasHandoverInMonth = hoList.some(row => {
        const pMs = Date.parse(row.pickup.pickedUpAt);
        const rawRMs = row.returned ? Date.parse(row.returned.occurredAt) : observationEndMs;
        const effRMs = Number.isFinite(rawRMs) && rawRMs <= observationEndMs ? rawRMs : observationEndMs;
        return Number.isFinite(pMs) && Number.isFinite(effRMs) && pMs < observationEndMs && effRMs > monthStartMs;
      });
      if (!hasFrozenRent && !hasFrozenCash && !hasHandoverInMonth) continue;
      let bucket = memberAgg.get(mKey);
      if (!bucket) {
        bucket = {
          member: m,
          originalRents: [],
          monthRents: [],
          monthRentReductions: [],
          monthReceived: [],
          monthRefunded: [],
          monthVoided: [],
          cashTimingUnknown: false,
          hasRentOrRentalInMonth: false,
          hasCashOrReductionInMonth: false,
          hasHandoverActiveInMonth: false,
        };
        memberAgg.set(mKey, bucket);
      }
      if (hasFrozenRent) bucket.hasRentOrRentalInMonth = true;
      if (hasFrozenCash) bucket.hasCashOrReductionInMonth = true;
      if (hasHandoverInMonth) bucket.hasHandoverActiveInMonth = true;
    }

    const activeMembers = [...memberAgg.entries()].filter(
      ([, b]) => b.hasRentOrRentalInMonth || b.hasCashOrReductionInMonth || b.hasHandoverActiveInMonth,
    );
    if (!activeMembers.length) continue;

    // 扫描全订单全部成员在观察窗口内的交接（含上月早领、本月补领的成员，准确识别跨月共持与历史覆盖范围）
    const orderHandoversByMember = new Map<string, readonly AccountingRentalHandover[]>();
    for (const vm of version.members) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const fullList = handoversByOrderMember.get(`${orderId}\u0000${mKey}`) ?? [];
      if (fullList.length) orderHandoversByMember.set(mKey, fullList);
    }

    let anyNewPickupInMonth = false;
    let anyCarryoverInMonth = false;
    let anyReturnedInMonth = false;
    let anyPartialReturnAsOfCutoff = false;
    let anyExchangeInMonth = false;
    let anyStaggeredReturnAsOfCutoff = false;
    let anyLateRecordedHandover = false;
    let anyHandoverRecordedAfterFrozen = false;
    let crossesVersionBoundary = false;
    let closedAfterPickup = false;
    let pickupAfterCloseOnly = false;
    const orderNewPickupBatches = new Set<string>();
    const orderNewPickupAllocs = new Set<string>();
    const allOrderPickupBatches = new Set<string>();
    const allOrderUniquePickups = new Set<string>();
    let minPickupMs = Infinity;
    let maxReturnMsAsOfCutoff = -Infinity;
    const memberReturnTimesAsOfCutoff: number[] = [];
    let anyReturnedAsOfCutoff = false;
    let anyOpenAsOfCutoff = false;
    const orderHandoverGaps = new Set<string>();

    const handoverSummaryByMember = new Map<string, {
      deliveredQuantity: number | null;
      returnedQuantity: number | null;
      openQuantity: number | null;
      openingCarryoverQuantity: number | null;
      newPickedUpQuantityInMonth: number | null;
      newReturnedQuantityInMonth: number | null;
      pickupBatchIds: string[];
      uniquePickupCount: number;
      newPickupCountInMonth: number;
      exchangeInCount: number;
      exchangeOutCount: number;
      exchangeInInMonthCount: number;
      exchangeOutInMonthCount: number;
      status: CompositionMemberHandoverStatus;
      scopedGaps: string[];
      hasCapacityConflict: boolean;
      hasSourceConflict: boolean;
      lotRegisteredQtyAtCutoff: number | null;
    }>();

    let orderOpeningQty: number | null = 0;
    let orderNewPickedQty: number | null = 0;
    let orderNewReturnedQty: number | null = 0;
    let orderEndingOpenQty: number | null = 0;

    for (const [mKey, b] of activeMembers) {
      const hoList = handoversByOrderMember.get(`${orderId}\u0000${mKey}`) ?? [];
      const { scopedGaps, hasScopedSourceConflict, hasScopedCapacityConflict } = scopeMemberEvidenceForOrder(mKey, orderId, hoList);
      for (const g of scopedGaps) orderHandoverGaps.add(g);
      const lotRegQty = b.member.source.kind === "lot"
        ? registeredAtInstant(registeredByMember.get(mKey), observationEndMs - 1)
        : null;

      if (handoverStatus !== "loaded" || !hoList.length) {
        orderOpeningQty = null;
        orderNewPickedQty = null;
        orderNewReturnedQty = null;
        orderEndingOpenQty = null;
        handoverSummaryByMember.set(mKey, {
          deliveredQuantity: null,
          returnedQuantity: null,
          openQuantity: null,
          openingCarryoverQuantity: null,
          newPickedUpQuantityInMonth: null,
          newReturnedQuantityInMonth: null,
          pickupBatchIds: [],
          uniquePickupCount: 0,
          newPickupCountInMonth: 0,
          exchangeInCount: 0,
          exchangeOutCount: 0,
          exchangeInInMonthCount: 0,
          exchangeOutInMonthCount: 0,
          status: (hasScopedSourceConflict || hasScopedCapacityConflict) ? "conflict" : "unverified_missing",
          scopedGaps,
          hasCapacityConflict: hasScopedCapacityConflict,
          hasSourceConflict: hasScopedSourceConflict,
          lotRegisteredQtyAtCutoff: lotRegQty,
        });
        continue;
      }

      const bySourceAlloc = new Map<string, {
        pickupQty: number;
        pickupBatchId: string;
        pickedUpMs: number;
        splits: AccountingRentalHandover[];
      }>();
      const memberNewPickups = new Set<string>();
      let exchangeInCount = 0;
      let exchangeOutCount = 0;
      let exchangeInInMonthCount = 0;
      let exchangeOutInMonthCount = 0;
      let openingQty = 0;
      let newPickedQty = 0;
      let newReturnedQty = 0;
      let cumulativeReturnedQty = 0;
      let openQty = 0;
      let allPickupsAfterClose = closedAtMs !== null;

      for (const row of hoList) {
        const srcId = row.pickup.sourceAllocationId;
        const pMs = Date.parse(row.pickup.pickedUpAt);
        if (!Number.isFinite(pMs) || pMs >= observationEndMs) continue;

        const rawRMs = row.returned ? Date.parse(row.returned.occurredAt) : null;
        const effRMs = rawRMs !== null && Number.isFinite(rawRMs) && rawRMs <= observationEndMs ? rawRMs : observationEndMs;
        // 忽略 0ms 无效持有行，确保期初延续 + 本月新领 === 本月新还 + 期末在租恒等勾稽
        if (effRMs <= pMs) continue;
        const returnedByCutoff = rawRMs !== null && Number.isFinite(rawRMs) && rawRMs <= observationEndMs;
        const returnedBeforeMonthStart = returnedByCutoff && rawRMs! <= monthStartMs;
        const returnedInMonth = returnedByCutoff && (pMs >= monthStartMs ? rawRMs! >= monthStartMs : rawRMs! > monthStartMs) && rawRMs! <= observationEndMs;

        // 标注迟录归还/交接与冻结快照后登记的交接，提醒经营者区分发生时间与登记时间
        const returnRecordedMs = row.returned?.recordedAt ? Date.parse(row.returned.recordedAt) : null;
        if (returnRecordedMs !== null && Number.isFinite(returnRecordedMs) && returnRecordedMs > monthEndMs) {
          anyLateRecordedHandover = true;
        }
        const frozenSnapIso = basis === "adjusted"
          ? (b.member.adjustedSnapshotObservedAt ?? b.member.closedSnapshotObservedAt)
          : basis === "closed"
            ? b.member.closedSnapshotObservedAt
            : null;
        if (frozenSnapIso) {
          const frozenMs = Date.parse(frozenSnapIso);
          if (
            (returnRecordedMs !== null && Number.isFinite(returnRecordedMs) && returnRecordedMs > frozenMs)
            || (row.allocationUpdatedAt && Date.parse(row.allocationUpdatedAt) > frozenMs)
          ) {
            anyHandoverRecordedAfterFrozen = true;
          }
        }

        minPickupMs = Math.min(minPickupMs, pMs);
        if (closedAtMs === null || pMs < closedAtMs) allPickupsAfterClose = false;

        if (closedAtMs === null || pMs < closedAtMs) {
          if (pMs >= monthStartMs && pMs < observationEndMs) {
            anyNewPickupInMonth = true;
            newPickedQty += row.quantity;
            memberNewPickups.add(srcId);
            orderNewPickupAllocs.add(srcId);
            orderNewPickupBatches.add(row.pickup.batchId);
          } else if (pMs < monthStartMs && !returnedBeforeMonthStart) {
            anyCarryoverInMonth = true;
            openingQty += row.quantity;
          }
        }

        const pickupRev = resolveRevisionAt(history, pMs);
        if (pickupRev !== null && pickupRev !== version.revision) crossesVersionBoundary = true;
        if (closedAtMs !== null && pMs < closedAtMs && (!returnedByCutoff || rawRMs! >= closedAtMs)) {
          closedAfterPickup = true;
        }

        allOrderPickupBatches.add(row.pickup.batchId);
        allOrderUniquePickups.add(srcId);

        let group = bySourceAlloc.get(srcId);
        if (!group) {
          group = {
            pickupQty: row.pickup.quantity,
            pickupBatchId: row.pickup.batchId,
            pickedUpMs: pMs,
            splits: [],
          };
          bySourceAlloc.set(srcId, group);
        }
        group.splits.push(row);

        // 严守截止时点：换货仅统计发生时间 <= observationEndMs，月事件仅统计发生于 [monthStartMs, observationEndMs)
        if (row.exchangeIn) {
          const exMs = Date.parse(row.exchangeIn.occurredAt);
          if (Number.isFinite(exMs) && exMs <= observationEndMs) {
            exchangeInCount += 1;
            if (exMs >= monthStartMs && exMs < observationEndMs) {
              exchangeInInMonthCount += 1;
              anyExchangeInMonth = true;
            }
          }
        }
        if (row.exchangeOut) {
          const exMs = Date.parse(row.exchangeOut.occurredAt);
          if (Number.isFinite(exMs) && exMs <= observationEndMs) {
            exchangeOutCount += 1;
            if (exMs >= monthStartMs && exMs < observationEndMs) {
              exchangeOutInMonthCount += 1;
              anyExchangeInMonth = true;
            }
          }
        }

        if (returnedByCutoff && rawRMs !== null) {
          anyReturnedAsOfCutoff = true;
          cumulativeReturnedQty += row.quantity;
          maxReturnMsAsOfCutoff = Math.max(maxReturnMsAsOfCutoff, rawRMs);
          memberReturnTimesAsOfCutoff.push(rawRMs);
          if (returnedInMonth) {
            anyReturnedInMonth = true;
            newReturnedQty += row.quantity;
          }
          const pRev = resolveRevisionAt(history, pMs);
          const rRev = resolveRevisionAt(history, rawRMs);
          if (pRev !== null && rRev !== null && pRev !== rRev) crossesVersionBoundary = true;
        } else {
          anyOpenAsOfCutoff = true;
          openQty += row.quantity;
        }
      }

      if (allPickupsAfterClose && closedAtMs !== null) pickupAfterCloseOnly = true;

      let deliveredQty = 0;
      const memberBatches = new Set<string>();
      for (const grp of bySourceAlloc.values()) {
        // 严守历史截止：同一原领取拆成多条归还时，只有截至 cutoffMs 已发生部分归还（部分已还且部分仍未还，或多次不同时间已还）才标记部分归还！
        if (grp.splits.length > 1) {
          const splitRetTimes = grp.splits
            .map(s => (s.returned ? Date.parse(s.returned.occurredAt) : null))
            .filter((ms): ms is number => ms !== null && Number.isFinite(ms) && ms <= observationEndMs);
          const splitOpenCount = grp.splits.length - splitRetTimes.length;
          if ((splitRetTimes.length > 0 && splitOpenCount > 0) || new Set(splitRetTimes).size > 1) {
            anyPartialReturnAsOfCutoff = true;
          }
        }
        const effectiveQty = b.member.source.kind === "lot"
          ? grp.splits.reduce((acc, s) => acc + s.quantity, 0)
          : grp.pickupQty;
        deliveredQty += effectiveQty;
        memberBatches.add(grp.pickupBatchId);
      }

      if (orderOpeningQty !== null) orderOpeningQty += openingQty;
      if (orderNewPickedQty !== null) orderNewPickedQty += newPickedQty;
      if (orderNewReturnedQty !== null) orderNewReturnedQty += newReturnedQty;
      if (orderEndingOpenQty !== null) orderEndingOpenQty += openQty;

      const status: CompositionMemberHandoverStatus = (hasScopedSourceConflict || hasScopedCapacityConflict)
        ? "conflict"
        : deliveredQty >= b.member.quantity
          ? "verified_sufficient"
          : "verified_insufficient_qty";

      handoverSummaryByMember.set(mKey, {
        deliveredQuantity: deliveredQty,
        returnedQuantity: cumulativeReturnedQty,
        openQuantity: openQty,
        openingCarryoverQuantity: openingQty,
        newPickedUpQuantityInMonth: newPickedQty,
        newReturnedQuantityInMonth: newReturnedQty,
        pickupBatchIds: [...memberBatches].sort(),
        uniquePickupCount: bySourceAlloc.size,
        newPickupCountInMonth: memberNewPickups.size,
        exchangeInCount,
        exchangeOutCount,
        exchangeInInMonthCount,
        exchangeOutInMonthCount,
        status,
        scopedGaps,
        hasCapacityConflict: hasScopedCapacityConflict,
        hasSourceConflict: hasScopedSourceConflict,
        lotRegisteredQtyAtCutoff: lotRegQty,
      });
    }

    if ((anyReturnedAsOfCutoff && anyOpenAsOfCutoff) || new Set(memberReturnTimesAsOfCutoff).size > 1) {
      anyStaggeredReturnAsOfCutoff = true;
    }

    // 核定本订单的实际交接覆盖范围（四范围区分）
    const earliestOrderReferenceMs = Math.min(
      Number.isFinite(minPickupMs) ? minPickupMs : Infinity,
      Number.isFinite(minFeeStart) ? minFeeStart : Infinity,
    );
    const orderCoverageScope: CompositionFulfillmentCoverageScope =
      handoverStatus !== "loaded" || !handoverWindow || !Number.isFinite(handoverWinStartMs)
        ? "handover_unavailable"
        : Number.isFinite(earliestOrderReferenceMs) && handoverWinStartMs <= earliestOrderReferenceMs
          ? "full_order_covered"
          : handoverWinStartMs <= versionStartMs
            ? "version_window_covered"
            : "month_window_only";

    // 执行半开事件扫描，分别输出全观察窗、版本有效窗与当月窗口三层足量共持结果
    const coHold = handoverStatus === "loaded"
      ? sweepOrderConcurrentHolding({
          versionMembers: version.members,
          handoversByMember: orderHandoversByMember,
          registeredByMember,
          versionStartMs,
          versionEndMs,
          monthStartMs,
          monthEndMs,
          observationEndMs,
        })
      : {
          coHeldFullQtyMillisObserved: 0n,
          coHeldFullQtyMillisInVersion: 0n,
          coHeldFullQtyMillisInMonth: 0n,
          anyMemberHeldMillisObserved: 0n,
          anyMemberHeldMillisInVersion: 0n,
          anyMemberHeldMillisInMonth: 0n,
          memberQuantityHeldMillisInVersion: 0n,
          memberQuantityHeldMillisInMonth: 0n,
          observedFirstCoHeldAt: null,
          versionFirstCoHeldAt: null,
          monthFirstObservedCoHeldAt: null,
          sameBatchCoHeld: false,
          versionPeakConcurrentByMember: new Map<string, number>(),
          monthPeakConcurrentByMember: new Map<string, number>(),
          registeredBelowReqMembers: new Set<string>(),
        };

    // 只有历史覆盖足以确认上月未曾共持，且版本首次共持起时严格落在当月 [monthStartMs, observationEndMs) 内，才记本月首次形成共持！
    const canProveNotPreviouslyCoHeld =
      orderCoverageScope === "full_order_covered"
      || orderCoverageScope === "version_window_covered"
      || !anyCarryoverInMonth;
    const orderFirstCoHeldAt = orderCoverageScope === "full_order_covered" ? coHold.observedFirstCoHeldAt : null;
    const versionFirstCoHeldAt =
      orderCoverageScope === "full_order_covered" || orderCoverageScope === "version_window_covered" || !anyCarryoverInMonth
        ? coHold.versionFirstCoHeldAt
        : null;
    const firstCoHeldInMonth =
      canProveNotPreviouslyCoHeld
      && versionFirstCoHeldAt !== null
      && Date.parse(versionFirstCoHeldAt) >= monthStartMs
      && Date.parse(versionFirstCoHeldAt) < observationEndMs;

    const hasPhysicalActivityInMonth = anyNewPickupInMonth || anyCarryoverInMonth || anyReturnedInMonth || anyExchangeInMonth;
    const hasRentInMonth = activeMembers.some(([, b]) => b.hasRentOrRentalInMonth);
    const hasCashOnlyInMonth = !hasPhysicalActivityInMonth && !hasRentInMonth
      && activeMembers.some(([, b]) => b.hasCashOrReductionInMonth);

    const activeMemberMap = new Map(activeMembers);
    const presentMembersCount = activeMemberMap.size;
    const requiredMembersCount = version.members.length;
    const missingMemberLabels = version.members
      .filter(m => !activeMemberMap.has(`${m.source.kind}:${m.source.id}`))
      .map(m => m.source.label);

    let sufficientHandoverMembersCount = 0;
    const insufficientQtyMemberLabels: string[] = [];
    for (const vm of version.members) {
      const mKey = `${vm.source.kind}:${vm.source.id}`;
      const hs = handoverSummaryByMember.get(mKey);
      const regBelow = coHold.registeredBelowReqMembers.has(mKey);
      if (hs?.status === "verified_sufficient" && !regBelow) sufficientHandoverMembersCount += 1;
      else if (hs?.status === "verified_insufficient_qty" || regBelow) insufficientQtyMemberLabels.push(vm.source.label);
    }

    // Phase 4 & 5：仅因本订单真实冲突/订单异常判定 incomplete_evidence；
    // 部分入组批次不再抹除可证明实物数量，财务待归属在成员层显式标记 partialLotFinancialUnassigned！
    const hasOrderIssues = Boolean(order && order.issues.some(issue => issue !== "allocation_reversed"));
    const hasScopedHandoverConflict = [...handoverSummaryByMember.values()].some(
      h => h.status === "conflict" || h.hasCapacityConflict || h.hasSourceConflict,
    );
    const hasAnyPartialLotInOrder = activeMembers.some(([, b]) => b.member.quantity !== b.member.source.quantity);

    let classification: CompositionFulfillmentClassification;
    if (hasCashOnlyInMonth) {
      classification = "cash_or_adjustment_only_historical";
    } else if (hasOrderIssues || hasScopedHandoverConflict) {
      classification = "incomplete_evidence";
    } else if (presentMembersCount === requiredMembersCount && requiredMembersCount > 1) {
      if (coHold.coHeldFullQtyMillisInVersion > 0n && coHold.sameBatchCoHeld) {
        classification = "same_pickup_batch_co_held_sufficient_qty";
      } else if (coHold.coHeldFullQtyMillisInVersion > 0n) {
        classification = "multi_pickup_co_held_sufficient_qty";
      } else if (insufficientQtyMemberLabels.length > 0) {
        classification = "all_members_same_order_insufficient_qty";
      } else if (sufficientHandoverMembersCount === requiredMembersCount) {
        // 只有在全单或版本历史覆盖完整时，才可断言“累计覆盖全员但从未同时足量持有”；若仅单月窗口覆盖且有延续，退回待核！
        classification = canProveNotPreviouslyCoHeld
          ? "cumulative_all_members_never_co_held"
          : "all_members_same_order_unverified_as_kit";
      } else {
        classification = "all_members_same_order_unverified_as_kit";
      }
    } else if (presentMembersCount > 1) {
      classification = "partial_members_same_order";
    } else {
      classification = "solo_member_rental";
    }

    const monthEventTypes: CompositionOrderMonthEventType[] = [];
    if (anyNewPickupInMonth) monthEventTypes.push("new_pickup");
    if (anyCarryoverInMonth) monthEventTypes.push("carryover_active");
    if (anyReturnedInMonth) monthEventTypes.push("returned");
    if (anyPartialReturnAsOfCutoff) monthEventTypes.push("partial_return");
    if (anyExchangeInMonth) monthEventTypes.push("exchanged");
    if (firstCoHeldInMonth) monthEventTypes.push("first_co_held");
    if (hasCashOnlyInMonth) monthEventTypes.push("cash_or_adjustment_only");
    if (classification === "incomplete_evidence") monthEventTypes.push("evidence_incomplete");

    const evidenceNotes: string[] = [];
    if (classification === "same_pickup_batch_co_held_sufficient_qty") {
      evidenceNotes.push("same_pickup_batch_not_kit_identity");
    } else if (classification === "multi_pickup_co_held_sufficient_qty") {
      evidenceNotes.push("multi_pickup_co_held_not_kit_identity");
    } else if (classification === "cumulative_all_members_never_co_held") {
      evidenceNotes.push("cumulative_delivery_without_concurrent_co_holding");
    } else if (classification === "all_members_same_order_insufficient_qty") {
      evidenceNotes.push("delivered_quantity_below_kit_requirement");
    } else if (classification === "all_members_same_order_unverified_as_kit") {
      evidenceNotes.push("same_order_not_kit_proof");
    } else if (classification === "cash_or_adjustment_only_historical") {
      evidenceNotes.push("cash_or_adjustment_only_not_rental_count");
    }
    if (orderCoverageScope === "month_window_only") evidenceNotes.push("handover_month_window_only_history_limited");
    if (hasAnyPartialLotInOrder) evidenceNotes.push("partial_lot_share_unassigned");
    if (coHold.registeredBelowReqMembers.size > 0) evidenceNotes.push("registered_below_kit_requirement");
    if (pickupAfterCloseOnly) evidenceNotes.push("pickup_after_composition_close");
    if (anyPartialReturnAsOfCutoff) evidenceNotes.push("has_partial_return_split");
    if (anyStaggeredReturnAsOfCutoff) evidenceNotes.push("has_staggered_member_return");
    if (anyExchangeInMonth) evidenceNotes.push("has_physical_exchange");
    if (anyLateRecordedHandover) evidenceNotes.push("has_late_recorded_handover");
    if (anyHandoverRecordedAfterFrozen) evidenceNotes.push("handover_recorded_after_frozen_snapshot");
    if (crossesVersionBoundary) evidenceNotes.push("crosses_composition_revision_between_pickup_and_return");
    if (closedAfterPickup) evidenceNotes.push("composition_closed_during_order");
    if (hasNonCompositionLines) evidenceNotes.push("order_contains_other_assets");
    if (hasReduction) evidenceNotes.push("has_formal_rent_reduction");
    if (order && order.confirmedAdjustments !== null) evidenceNotes.push("has_exchange_or_extension_adjustment");
    if (activeMembers.some(([, b]) => b.cashTimingUnknown)) evidenceNotes.push("cash_timing_unknown");
    if (order) evidenceNotes.push(...order.issues);
    evidenceNotes.push(...orderHandoverGaps);

    if (!hasCashOnlyInMonth) {
      totalCoHeldMillisInMonth += coHold.coHeldFullQtyMillisInMonth;
      for (const bid of orderNewPickupBatches) summaryNewPickupBatches.add(bid);
      for (const aid of orderNewPickupAllocs) summaryNewPickupAllocs.add(aid);
      if (orderOpeningQty === null) summaryOpeningQty = null;
      else if (summaryOpeningQty !== null) summaryOpeningQty += orderOpeningQty;
      if (orderNewPickedQty === null) summaryNewPickedQty = null;
      else if (summaryNewPickedQty !== null) summaryNewPickedQty += orderNewPickedQty;
      if (orderNewReturnedQty === null) summaryNewReturnedQty = null;
      else if (summaryNewReturnedQty !== null) summaryNewReturnedQty += orderNewReturnedQty;
      if (orderEndingOpenQty === null) summaryEndingOpenQty = null;
      else if (summaryEndingOpenQty !== null) summaryEndingOpenQty += orderEndingOpenQty;
    }

    const orderCurrency: string | null =
      order?.currency ?? activeMembers.find(([, b]) => b.member.currency)?.[1].member.currency ?? null;

    const orderMembers: CompositionFulfillmentOrderMember[] = activeMembers.map(([mKey, b]) => {
      const mb = monthMemberOrderEntries.get(`${orderId}\u0000${mKey}`);
      const wb = windowAttrByOrderMember.get(`${orderId}\u0000${mKey}`);
      const hs = handoverSummaryByMember.get(mKey)!;
      const versionPeakHeld = handoverStatus === "loaded" && hs.uniquePickupCount > 0
        ? (coHold.versionPeakConcurrentByMember.get(mKey) ?? 0)
        : null;
      const monthPeakHeld = handoverStatus === "loaded" && hs.uniquePickupCount > 0
        ? (coHold.monthPeakConcurrentByMember.get(mKey) ?? 0)
        : null;
      const regBelow = coHold.registeredBelowReqMembers.has(mKey);
      const partialLotFinancialUnassigned = b.member.quantity !== b.member.source.quantity;

      const currentMonthRent = isFrozenBasis
        ? sumNullable([...(mb?.attributedRents ?? []), ...(mb?.unassignedRents ?? [])])
        : sumNullable(b.monthRents);
      const currentMonthRentReduction = isFrozenBasis
        ? sumNullable(mb?.attributedRentReductions ?? [])
        : sumNullable(b.monthRentReductions);
      const currentMonthAttributedRent = sumNullable(mb?.attributedRents ?? []);
      const currentMonthUnassignedRent = sumNullable(mb?.unassignedRents ?? []);

      const currentMonthReceived = isFrozenBasis
        ? sumNullable([...(mb?.attributedReceived ?? []), ...(mb?.unassignedReceived ?? [])])
        : b.cashTimingUnknown && !b.monthReceived.length
          ? null
          : sumNullable(b.monthReceived);
      const currentMonthRefunded = isFrozenBasis
        ? sumNullable([...(mb?.attributedRefunded ?? []), ...(mb?.unassignedRefunded ?? [])])
        : b.cashTimingUnknown && !b.monthRefunded.length
          ? null
          : sumNullable(b.monthRefunded);
      const currentMonthVoided = isFrozenBasis
        ? sumNullable([...(mb?.attributedVoided ?? []), ...(mb?.unassignedVoided ?? [])])
        : b.cashTimingUnknown && !b.monthVoided.length
          ? null
          : sumNullable(b.monthVoided);
      const currentMonthNetCash =
        !b.cashTimingUnknown && (currentMonthReceived !== null || currentMonthRefunded !== null || currentMonthVoided !== null)
          ? sumMoney([currentMonthReceived ?? 0, -(currentMonthRefunded ?? 0), -(currentMonthVoided ?? 0)])
          : null;

      const windowAttributedRent = sumNullable(wb?.attributedRents ?? []);
      const windowAttributedReceived = sumNullable(wb?.attributedReceived ?? []);
      const windowAttributedRefunded = sumNullable(wb?.attributedRefunded ?? []);
      const windowAttributedVoided = sumNullable(wb?.attributedVoided ?? []);
      const windowUnassignedByMetric: CompositionUnassignedMetricBucket[] = wb
        ? [...wb.unassignedBuckets.values()]
            .map(item => ({
              metric: item.metric,
              currency: item.currency,
              taxBasis: item.taxBasis,
              reason: item.reason,
              count: item.count,
              amount: sumNullable(item.amounts),
            }))
            .sort((a, b2) => a.metric.localeCompare(b2.metric) || a.reason.localeCompare(b2.reason))
        : [];

      let attributionCoverage: CompositionOrderAttributionCoverage = "outside";
      if (wb) {
        if (wb.attributedLineCount > 0 && wb.unassignedLineCount === 0 && wb.outsideLineCount === 0) {
          attributionCoverage = "all_lines_attributed";
        } else if (wb.attributedLineCount > 0) {
          attributionCoverage = "partially_attributed";
        } else if (wb.unassignedLineCount > 0) {
          attributionCoverage = "unassigned";
        }
      } else if (mb) {
        const hasAttr = mb.attributedRents.length + mb.attributedReceived.length + mb.attributedRefunded.length + mb.attributedVoided.length > 0;
        const hasUn = mb.unassignedRents.length + mb.unassignedReceived.length + mb.unassignedRefunded.length + mb.unassignedVoided.length > 0;
        if (hasAttr && !hasUn) attributionCoverage = "all_lines_attributed";
        else if (hasAttr && hasUn) attributionCoverage = "partially_attributed";
        else if (hasUn) attributionCoverage = "unassigned";
      }

      const stat = memberStats.get(mKey);
      if (stat && !hasCashOnlyInMonth && !pickupAfterCloseOnly) {
        if (classification === "same_pickup_batch_co_held_sufficient_qty") {
          stat.samePickupBatchCoHeldCount += 1;
          stat.allCount += 1;
          if (currentMonthRent !== null) stat.sharedConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.sharedAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.sharedUnassignedRents.push(currentMonthUnassignedRent);
        } else if (classification === "multi_pickup_co_held_sufficient_qty") {
          stat.multiPickupCoHeldCount += 1;
          stat.allCount += 1;
          if (currentMonthRent !== null) stat.sharedConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.sharedAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.sharedUnassignedRents.push(currentMonthUnassignedRent);
        } else if (classification === "cumulative_all_members_never_co_held") {
          stat.cumulativeNeverCoHeldCount += 1;
          stat.allCount += 1;
          if (currentMonthRent !== null) stat.sharedConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.sharedAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.sharedUnassignedRents.push(currentMonthUnassignedRent);
        } else if (classification === "all_members_same_order_insufficient_qty" || classification === "all_members_same_order_unverified_as_kit") {
          stat.allCount += 1;
          if (currentMonthRent !== null) stat.sharedConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.sharedAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.sharedUnassignedRents.push(currentMonthUnassignedRent);
        } else if (classification === "partial_members_same_order") {
          stat.partialCount += 1;
          if (currentMonthRent !== null) stat.sharedConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.sharedAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.sharedUnassignedRents.push(currentMonthUnassignedRent);
        } else if (classification === "solo_member_rental") {
          stat.soloCount += 1;
          if (hs.status === "verified_sufficient" || hs.status === "verified_insufficient_qty") {
            stat.verifiedPhysicalSoloCount += 1;
          }
          if (currentMonthRent !== null) stat.soloConfirmedRents.push(currentMonthRent);
          if (currentMonthAttributedRent !== null) stat.soloAttributedRents.push(currentMonthAttributedRent);
          if (currentMonthUnassignedRent !== null) stat.soloUnassignedRents.push(currentMonthUnassignedRent);
        }
        if (windowAttributedRent !== null) stat.windowRents.push(windowAttributedRent);
        if (order) for (const issue of order.issues) stat.gaps.add(issue);
        if (b.cashTimingUnknown) stat.gaps.add("cash_timing_unknown");
        if (regBelow) stat.gaps.add("registered_below_kit_requirement");
      }

      // 严格按原凭证税口径分列当月租金与资金明细，防止同成员其他来源（如养护单）税口径串组
      const financialsByTaxBasis: CompositionOrderMemberTaxBasisBreakdown[] = [];
      if (mb && mb.byTaxBasis.size > 0) {
        const sortedTbs = [...mb.byTaxBasis.keys()].sort();
        for (const tbKey of sortedTbs) {
          const tb = mb.byTaxBasis.get(tbKey)!;
          const tbConfirmedRent = isFrozenBasis
            ? sumNullable([...tb.attributedRents, ...tb.unassignedRents])
            : sortedTbs.length === 1 && tbKey === "unspecified" && b.monthRents.length > 0
              ? sumNullable(b.monthRents)
              : sumNullable([...tb.attributedRents, ...tb.unassignedRents]);
          const tbAttributedRent = sumNullable(tb.attributedRents);
          const tbUnassignedRent = sumNullable(tb.unassignedRents);
          const tbReceived = isFrozenBasis
            ? sumNullable([...tb.attributedReceived, ...tb.unassignedReceived])
            : b.cashTimingUnknown && !tb.attributedReceived.length && !tb.unassignedReceived.length
              ? null
              : tb.attributedReceived.length || tb.unassignedReceived.length
                ? sumNullable([...tb.attributedReceived, ...tb.unassignedReceived])
                : sortedTbs.length === 1 && tbKey === "unspecified"
                  ? sumNullable(b.monthReceived)
                  : null;
          const tbRefunded = isFrozenBasis
            ? sumNullable([...tb.attributedRefunded, ...tb.unassignedRefunded])
            : b.cashTimingUnknown && !tb.attributedRefunded.length && !tb.unassignedRefunded.length
              ? null
              : tb.attributedRefunded.length || tb.unassignedRefunded.length
                ? sumNullable([...tb.attributedRefunded, ...tb.unassignedRefunded])
                : sortedTbs.length === 1 && tbKey === "unspecified"
                  ? sumNullable(b.monthRefunded)
                  : null;
          const tbVoided = isFrozenBasis
            ? sumNullable([...tb.attributedVoided, ...tb.unassignedVoided])
            : b.cashTimingUnknown && !tb.attributedVoided.length && !tb.unassignedVoided.length
              ? null
              : tb.attributedVoided.length || tb.unassignedVoided.length
                ? sumNullable([...tb.attributedVoided, ...tb.unassignedVoided])
                : sortedTbs.length === 1 && tbKey === "unspecified"
                  ? sumNullable(b.monthVoided)
                  : null;
          const tbNetCash =
            !b.cashTimingUnknown && (tbReceived !== null || tbRefunded !== null || tbVoided !== null)
              ? sumMoney([tbReceived ?? 0, -(tbRefunded ?? 0), -(tbVoided ?? 0)])
              : null;
          financialsByTaxBasis.push({
            taxBasis: tbKey,
            confirmedRent: tbConfirmedRent,
            attributedRent: tbAttributedRent,
            unassignedRent: tbUnassignedRent,
            receivedCash: tbReceived,
            refundedCash: tbRefunded,
            voidedCash: tbVoided,
            netCash: tbNetCash,
            cashTimingUnknown: b.cashTimingUnknown,
            unassignedByMetric: [...tb.unassignedBuckets.values()]
              .map(u => ({
                metric: u.metric,
                currency: u.currency,
                taxBasis: u.taxBasis,
                reason: u.reason,
                count: u.count,
                amount: sumNullable(u.amounts),
              }))
              .sort((x, y) => x.metric.localeCompare(y.metric) || x.reason.localeCompare(y.reason)),
          });
        }
      } else if (
        currentMonthRent !== null
        || currentMonthReceived !== null
        || currentMonthRefunded !== null
        || currentMonthVoided !== null
        || b.cashTimingUnknown
      ) {
        // 原订单行本身不含独立税口径字段时归入 unspecified，绝不借用养护单等其他凭证的税口径
        financialsByTaxBasis.push({
          taxBasis: "unspecified",
          confirmedRent: currentMonthRent,
          attributedRent: currentMonthAttributedRent,
          unassignedRent: currentMonthUnassignedRent,
          receivedCash: currentMonthReceived,
          refundedCash: currentMonthRefunded,
          voidedCash: currentMonthVoided,
          netCash: currentMonthNetCash,
          cashTimingUnknown: b.cashTimingUnknown,
          unassignedByMetric: windowUnassignedByMetric.filter(u => u.taxBasis === "unspecified"),
        });
      }

      return {
        kind: b.member.source.kind,
        id: b.member.source.id,
        label: b.member.source.label,
        itemGroupId: b.member.source.itemGroupId,
        requiredQuantity: b.member.quantity,
        deliveredQuantity: hs.deliveredQuantity,
        peakConcurrentHeldQuantity: versionPeakHeld,
        versionPeakConcurrentHeldQuantity: versionPeakHeld,
        monthPeakConcurrentHeldQuantity: monthPeakHeld,
        returnedQuantity: hs.returnedQuantity,
        openQuantity: hs.openQuantity,
        openingCarryoverQuantity: hs.openingCarryoverQuantity,
        newPickedUpQuantityInMonth: hs.newPickedUpQuantityInMonth,
        newReturnedQuantityInMonth: hs.newReturnedQuantityInMonth,
        cumulativeReturnedQuantityAsOfCutoff: hs.returnedQuantity,
        endingOpenQuantityAsOfCutoff: hs.openQuantity,
        lotRegisteredQuantityAsOfCutoff: hs.lotRegisteredQtyAtCutoff,
        partialLotFinancialUnassigned,
        pickupBatchIds: hs.pickupBatchIds,
        uniquePickupCount: hs.uniquePickupCount,
        newPickupCountInMonth: hs.newPickupCountInMonth,
        exchangeInCount: hs.exchangeInCount,
        exchangeOutCount: hs.exchangeOutCount,
        exchangeInInMonthCount: hs.exchangeInInMonthCount,
        exchangeOutInMonthCount: hs.exchangeOutInMonthCount,
        handoverStatus: hs.status,
        scopedGaps: hs.scopedGaps,
        registeredBelowRequirement: regBelow,
        hasCapacityConflict: hs.hasCapacityConflict,
        memberOriginalRent: sumNullable(b.originalRents),
        currentMonthRent,
        currentMonthRentReduction,
        currentMonthAttributedRent,
        currentMonthUnassignedRent,
        currentMonthReceived,
        currentMonthRefunded,
        currentMonthVoided,
        currentMonthNetCash,
        windowAttributedRent,
        windowAttributedReceived,
        windowAttributedRefunded,
        windowAttributedVoided,
        windowUnassignedByMetric,
        financialsByTaxBasis,
        confirmedRent: currentMonthRent,
        rentReduction: currentMonthRentReduction,
        receivedCash: currentMonthReceived,
        refundedCash: currentMonthRefunded,
        voidedCash: currentMonthVoided,
        attributionCoverage,
        attributedToComposition: attributionCoverage === "all_lines_attributed",
      };
    });

    // 精准判定本订单的持有时长证据状态（区分真实零、部分覆盖与缺证）
    const membersWithHandover = orderMembers.filter(m => m.handoverStatus !== "unverified_missing").length;
    const holdingEvidenceStatus: CompositionHoldingEvidenceStatus =
      handoverStatus !== "loaded"
        ? "missing"
        : hasCashOnlyInMonth && !hasScopedHandoverConflict
          ? "verified"
          : membersWithHandover === 0
            ? "missing"
            : membersWithHandover === orderMembers.length && !hasScopedHandoverConflict && orderHandoverGaps.size === 0
              ? "verified"
              : "partial";

    orderRecords.push({
      orderId,
      currency: orderCurrency,
      classification,
      coverageScope: orderCoverageScope,
      coverageWindow:
        handoverWindow && Number.isFinite(handoverWinStartMs) && Number.isFinite(handoverWinEndMs)
          ? { startAt: handoverWindow.startAt, endAt: new Date(Math.min(handoverWinEndMs, observationEndMs)).toISOString() }
          : null,
      observationCutoffAt,
      monthEventTypes,
      orderOriginalRent: order?.confirmedRent ?? null,
      feeStartAt: Number.isFinite(minFeeStart) ? new Date(minFeeStart).toISOString() : null,
      feeEndAt: Number.isFinite(maxFeeEnd) ? new Date(maxFeeEnd).toISOString() : null,
      pickupStartAt: Number.isFinite(minPickupMs) ? new Date(minPickupMs).toISOString() : null,
      returnEndAt: Number.isFinite(maxReturnMsAsOfCutoff) ? new Date(maxReturnMsAsOfCutoff).toISOString() : null,
      pickupBatchCount: allOrderPickupBatches.size,
      uniquePickupCount: allOrderUniquePickups.size,
      uniquePickupAllocationCount: allOrderUniquePickups.size,
      newPickupCountInMonth: orderNewPickupAllocs.size,
      newPickupBatchCountInMonth: orderNewPickupBatches.size,
      newPickupAllocationCountInMonth: orderNewPickupAllocs.size,
      openingCarryoverQuantity: orderOpeningQty,
      newPickedUpQuantityInMonth: orderNewPickedQty,
      newReturnedQuantityInMonth: orderNewReturnedQty,
      endingOpenQuantityAsOfCutoff: orderEndingOpenQty,
      coHeldFullQtyMillis: coHold.coHeldFullQtyMillisInVersion.toString(),
      coHeldFullQtyMillisInVersion: coHold.coHeldFullQtyMillisInVersion.toString(),
      coHeldFullQtyMillisInMonth: coHold.coHeldFullQtyMillisInMonth.toString(),
      coHeldFullQtyMillisObserved: coHold.coHeldFullQtyMillisObserved.toString(),
      holdingEvidenceStatus,
      anyMemberHeldMillisInMonth: holdingEvidenceStatus === "missing" ? null : coHold.anyMemberHeldMillisInMonth.toString(),
      anyMemberHeldMillisInVersion: holdingEvidenceStatus === "missing" ? null : coHold.anyMemberHeldMillisInVersion.toString(),
      anyMemberHeldMillisObserved: holdingEvidenceStatus === "missing" ? null : coHold.anyMemberHeldMillisObserved.toString(),
      memberQuantityHeldMillisInMonth: holdingEvidenceStatus === "missing" ? null : coHold.memberQuantityHeldMillisInMonth.toString(),
      memberQuantityHeldMillisInVersion: holdingEvidenceStatus === "missing" ? null : coHold.memberQuantityHeldMillisInVersion.toString(),
      firstCoHeldAt: versionFirstCoHeldAt,
      orderFirstCoHeldAt,
      versionFirstCoHeldAt,
      monthFirstObservedCoHeldAt: coHold.monthFirstObservedCoHeldAt,
      hasPartialReturn: anyPartialReturnAsOfCutoff,
      hasStaggeredReturn: anyStaggeredReturnAsOfCutoff,
      hasExchange: anyExchangeInMonth,
      crossesVersionBoundary,
      closedAfterPickup,
      hasReduction,
      hasAdjustments: Boolean(order && order.confirmedAdjustments !== null),
      hasNonCompositionLines,
      issues: order ? [...order.issues] : [],
      handoverGaps: [...orderHandoverGaps].sort(),
      requiredMembersCount,
      presentMembersCount,
      sufficientHandoverMembersCount,
      missingMemberLabels,
      insufficientQtyMemberLabels,
      members: orderMembers,
      evidenceNotes: [...new Set(evidenceNotes)],
    });
  }

  orderRecords.sort(
    (a, b) =>
      (b.pickupStartAt ?? b.feeStartAt ?? "").localeCompare(a.pickupStartAt ?? a.feeStartAt ?? "")
      || a.orderId.localeCompare(b.orderId),
  );

  const memberBreakdown: CompositionFulfillmentMemberSummary[] = [...memberStats.values()].map(s => {
    const mKey = `${s.member.source.kind}:${s.member.source.id}`;
    const ho = handoversByKey.get(mKey);
    const hasMonthGap = Boolean(
      ho?.gaps.some(g => Date.parse(g.startAt) < observationEndMs && Date.parse(g.endAt) > monthStartMs),
    );
    const handoverCoverage: CompositionFulfillmentMemberSummary["handoverCoverage"] =
      handoverStatus !== "loaded" || !ho
        ? "missing"
        : !hasMonthGap && !capacityConflictMembers.has(mKey)
          ? "complete"
          : "partial";
    return {
      kind: s.member.source.kind,
      id: s.member.source.id,
      label: s.member.source.label,
      itemGroupId: s.member.source.itemGroupId,
      requiredQuantity: s.member.quantity,
      samePickupBatchCoHeldCount: s.samePickupBatchCoHeldCount,
      multiPickupCoHeldCount: s.multiPickupCoHeldCount,
      cumulativeNeverCoHeldCount: s.cumulativeNeverCoHeldCount,
      sameOrderAllMembersCount: s.allCount,
      sameOrderPartialMembersCount: s.partialCount,
      soloRentalCount: s.soloCount,
      verifiedPhysicalSoloCount: s.verifiedPhysicalSoloCount,
      soloConfirmedRent: sumNullable(s.soloConfirmedRents),
      soloAttributedRent: sumNullable(s.soloAttributedRents),
      soloUnassignedRent: sumNullable(s.soloUnassignedRents),
      sharedConfirmedRent: sumNullable(s.sharedConfirmedRents),
      sharedAttributedRent: sumNullable(s.sharedAttributedRents),
      sharedUnassignedRent: sumNullable(s.sharedUnassignedRents),
      windowAttributedRent: sumNullable(s.windowRents),
      handoverCoverage,
      currency: s.member.currency ?? null,
      gaps: [...s.gaps].sort(),
    };
  });

  const rentalOrders = orderRecords.filter(o => o.classification !== "cash_or_adjustment_only_historical");
  const cashOnlyHistoricalOrderCount = orderRecords.length - rentalOrders.length;
  const samePickupBatchCoHeldCount = rentalOrders.filter(o => o.classification === "same_pickup_batch_co_held_sufficient_qty").length;
  const multiPickupCoHeldCount = rentalOrders.filter(o => o.classification === "multi_pickup_co_held_sufficient_qty").length;
  const cumulativeAllMembersNeverCoHeldCount = rentalOrders.filter(o => o.classification === "cumulative_all_members_never_co_held").length;
  const allMembersInsufficientQtyCount = rentalOrders.filter(o => o.classification === "all_members_same_order_insufficient_qty").length;
  const sameOrderAllMembersCount = rentalOrders.filter(o => o.classification === "all_members_same_order_unverified_as_kit").length;
  const sameOrderPartialMembersCount = rentalOrders.filter(o => o.classification === "partial_members_same_order").length;
  const soloMemberRentalCount = rentalOrders.filter(o => o.classification === "solo_member_rental").length;
  const incompleteEvidenceOrderCount = rentalOrders.filter(o => o.classification === "incomplete_evidence").length;

  const newPickupOrderCount = rentalOrders.filter(o => o.monthEventTypes.includes("new_pickup")).length;
  const carryoverActiveOrderCount = rentalOrders.filter(o => o.monthEventTypes.includes("carryover_active")).length;
  const returnedOrderCount = rentalOrders.filter(o => o.monthEventTypes.includes("returned")).length;
  const partialReturnOrderCount = rentalOrders.filter(o => o.hasPartialReturn).length;
  const exchangedOrderCount = rentalOrders.filter(o => o.hasExchange).length;
  const firstCoHeldInMonthOrderCount = rentalOrders.filter(o => o.monthEventTypes.includes("first_co_held")).length;

  const anyAllMembersCoHeldCandidate =
    samePickupBatchCoHeldCount > 0
    || multiPickupCoHeldCount > 0
    || sameOrderAllMembersCount > 0
    || incompleteEvidenceOrderCount > 0;
  const hasAnyPartialLot = members.some(m => m.quantity !== m.source.quantity);

  let wholeKitProofStatus: CompositionWholeKitProofStatus;
  let verifiedWholeKitCount: number | null;
  if (handoverStatus === "forbidden") {
    wholeKitProofStatus = "handover_access_restricted";
    verifiedWholeKitCount = null;
  } else if (handoverStatus === "read_limit") {
    wholeKitProofStatus = "handover_read_limit_exceeded";
    verifiedWholeKitCount = null;
  } else if (handoverStatus === "future_window") {
    wholeKitProofStatus = "future_window";
    verifiedWholeKitCount = null;
  } else if (
    handoverStatus !== "loaded"
    || totalHandoverGapCount > 0
    || capacityConflictMembers.size > 0
    || hasAnyPartialLot
    || incompleteEvidenceOrderCount > 0
  ) {
    wholeKitProofStatus = "handover_evidence_incomplete";
    verifiedWholeKitCount = null;
  } else if (!anyAllMembersCoHeldCandidate) {
    wholeKitProofStatus = "proven_zero_no_matching_orders";
    verifiedWholeKitCount = 0;
  } else if (anyCompositionIdentityNotRecorded) {
    wholeKitProofStatus = "composition_identity_not_recorded";
    verifiedWholeKitCount = null;
  } else {
    wholeKitProofStatus = "handover_evidence_incomplete";
    verifiedWholeKitCount = null;
  }

  const splitKitContribution = buildSplitKitContribution(orderRecords);

  return {
    verifiedWholeKitCount,
    wholeKitProofStatus,
    wholeKitProofLimitation: LIMITATION_MESSAGES[wholeKitProofStatus],
    coverageScope:
      rentalOrders.length > 0 && rentalOrders.every(o => o.coverageScope === "full_order_covered")
        ? "full_order_covered"
        : summaryCoverageScope,
    handoverWindow,
    observationCutoffAt,
    distinctRentalOrderCount: rentalOrders.length,
    cashOnlyHistoricalOrderCount,
    newPickupOrderCount,
    newUniquePickupCount: summaryNewPickupAllocs.size,
    newPickupBatchCount: summaryNewPickupBatches.size,
    newPickupAllocationCount: summaryNewPickupAllocs.size,
    carryoverActiveOrderCount,
    returnedOrderCount,
    partialReturnOrderCount,
    exchangedOrderCount,
    firstCoHeldInMonthOrderCount,
    openingCarryoverQuantity: rentalOrders.length ? summaryOpeningQty : 0,
    newPickedUpQuantityInMonth: rentalOrders.length ? summaryNewPickedQty : 0,
    newReturnedQuantityInMonth: rentalOrders.length ? summaryNewReturnedQty : 0,
    endingOpenQuantityAsOfCutoff: rentalOrders.length ? summaryEndingOpenQty : 0,
    samePickupBatchCoHeldCount,
    multiPickupCoHeldCount,
    cumulativeAllMembersNeverCoHeldCount,
    allMembersInsufficientQtyCount,
    sameOrderAllMembersCount,
    sameOrderPartialMembersCount,
    soloMemberRentalCount,
    incompleteEvidenceOrderCount,
    coHeldDurationMillisInMonth: totalCoHeldMillisInMonth.toString(),
    handoverEvidenceLoaded: handoverStatus === "loaded",
    handoverGapCount: totalHandoverGapCount,
    crossMonthDedupeNote: CROSS_MONTH_DEDUPE_NOTE,
    splitKitContribution,
    orders: orderRecords,
    memberBreakdown,
  };
}
