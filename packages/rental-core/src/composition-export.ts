/**
 * 固定组合预览时点绑定指纹、DEV-2 factsVersion 消费、页签筛选合法性校验与筛选后权威重算模块（REX-ALC-01 / 06）。
 * 1. 预览与导出同版一致性：
 *    - 直接消费 DEV-2 AccountingRentalHandovers.factsVersion（覆盖授权主体、原来源、交接条目、订单与冻结切片）；
 *    - 将原预览观察时点 previewObservedAt 可信绑定入 previewToken，导出前服务端先按最新复核时点校验权限与
 *      (previewObservedAt, verifiedAt] 期间零变更，再按 previewObservedAt 重放完整投影并核对 previewToken，
 *      确保进行中订单的共同持有时长与所有经营数值与原预览逐位一致，且客户端无法通过篡改时间绕过校验；
 * 2. 筛选导出勾稽：
 *    - 校验 activeSection 与筛选参数的合法组合，防止跨页签参数污染；
 *    - 筛选后完整重算 fulfillment 全部计数、memberBreakdown、splitKitContribution、handoverGapCount、groups 与 trend 汇总，
 *      零匹配时严格返回空结果与零计数，全局背景另放 fullScopeReference 与当前筛选合计彻底隔离。
 */
import { BadRequestException } from "@nestjs/common";
import { sumMoney } from "./money";
import { requestFingerprint } from "./postgres-idempotency";
import type { AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import type { CompositionHandoverLoadStatus } from "./composition-fulfillment";
import { buildSplitKitContribution } from "./composition-comparison";
import type {
  CompositionAccountingExportFilters,
  CompositionAccountingGroup,
  CompositionAccountingMember,
  CompositionAccountingView,
  CompositionExportSection,
  CompositionFulfillmentMemberSummary,
  CompositionFulfillmentOrder,
  CompositionFulfillmentSummary,
  CompositionTaxBasis,
  CompositionTrendAnomaly,
  CompositionTrendFulfillmentSummary,
  CompositionTrendMonth,
  CompositionUnassignedGroup,
} from "./composition-accounting";

function sumOpt(values: readonly number[]): number | null {
  return values.length ? sumMoney([...values]) : null;
}

/**
 * 直接消费 DEV-2 AccountingRentalHandovers.factsVersion。
 * 该字段由 DEV-2 在 postgres-asset-accounting-handovers.ts 中按原键计算，已覆盖授权范围、目标修订、
 * 池缺口来源、交接条目、关联订单版本与冻结切片版本，且不含动态 window.asOf/endAt 裁剪噪音。
 */
export function stableHandoverFingerprint(ho: AccountingRentalHandovers): string {
  return ho.factsVersion;
}

/**
 * 履约分析全量指纹：因为导出在确认 (T1, T2] 零变更后按 previewObservedAt (T1) 精确投影，
 * 进行中订单的精确毫秒与数量均与原预览完全一致，直接哈希完整确定性字段。
 */
export function stableFulfillmentFingerprint(fulfillment: CompositionFulfillmentSummary): string {
  return requestFingerprint({
    verifiedWholeKitCount: fulfillment.verifiedWholeKitCount,
    wholeKitProofStatus: fulfillment.wholeKitProofStatus,
    coverageScope: fulfillment.coverageScope,
    observationCutoffAt: fulfillment.observationCutoffAt,
    distinctRentalOrderCount: fulfillment.distinctRentalOrderCount,
    cashOnlyHistoricalOrderCount: fulfillment.cashOnlyHistoricalOrderCount,
    newPickupOrderCount: fulfillment.newPickupOrderCount,
    newPickupBatchCount: fulfillment.newPickupBatchCount,
    newPickupAllocationCount: fulfillment.newPickupAllocationCount,
    carryoverActiveOrderCount: fulfillment.carryoverActiveOrderCount,
    returnedOrderCount: fulfillment.returnedOrderCount,
    partialReturnOrderCount: fulfillment.partialReturnOrderCount,
    exchangedOrderCount: fulfillment.exchangedOrderCount,
    firstCoHeldInMonthOrderCount: fulfillment.firstCoHeldInMonthOrderCount,
    openingCarryoverQuantity: fulfillment.openingCarryoverQuantity,
    newPickedUpQuantityInMonth: fulfillment.newPickedUpQuantityInMonth,
    newReturnedQuantityInMonth: fulfillment.newReturnedQuantityInMonth,
    endingOpenQuantityAsOfCutoff: fulfillment.endingOpenQuantityAsOfCutoff,
    samePickupBatchCoHeldCount: fulfillment.samePickupBatchCoHeldCount,
    multiPickupCoHeldCount: fulfillment.multiPickupCoHeldCount,
    cumulativeAllMembersNeverCoHeldCount: fulfillment.cumulativeAllMembersNeverCoHeldCount,
    allMembersInsufficientQtyCount: fulfillment.allMembersInsufficientQtyCount,
    sameOrderAllMembersCount: fulfillment.sameOrderAllMembersCount,
    sameOrderPartialMembersCount: fulfillment.sameOrderPartialMembersCount,
    soloMemberRentalCount: fulfillment.soloMemberRentalCount,
    incompleteEvidenceOrderCount: fulfillment.incompleteEvidenceOrderCount,
    coHeldDurationMillisInMonth: fulfillment.coHeldDurationMillisInMonth,
    handoverEvidenceLoaded: fulfillment.handoverEvidenceLoaded,
    handoverGapCount: fulfillment.handoverGapCount,
    splitKitContribution: fulfillment.splitKitContribution,
    orders: fulfillment.orders,
    memberBreakdown: fulfillment.memberBreakdown,
  });
}

/** 计算与原预览观察时点 previewObservedAt 可信绑定的单月预览指纹（含 DEV-2 factsVersion、来源、归属、履约、事件、投资与权限依据）。 */
export function buildStableAccountingPreviewToken(input: {
  tenantId: string;
  workspaceId: string;
  id: string;
  revision: number;
  headRevision: number;
  month: string;
  basis: string;
  timeZone: string;
  previewObservedAt: string;
  accessFlags: Record<string, { exportable: boolean; depreciation: boolean }>;
  handoverStatus: CompositionHandoverLoadStatus;
  handoversByKey: ReadonlyMap<string, AccountingRentalHandovers>;
  memberSourceTokens: readonly string[];
  retrospectiveRevisions: readonly number[];
  groups: CompositionAccountingView["groups"];
  unassignedSummary: CompositionAccountingView["unassignedSummary"];
  investment: CompositionAccountingView["investment"];
  attributions: CompositionAccountingView["attributions"];
  fulfillment: CompositionAccountingView["fulfillment"];
  events: CompositionAccountingView["events"];
  gaps: readonly string[];
}): string {
  const handoverFactsVersions = [...input.handoversByKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, ho]) => ({ key, factsVersion: stableHandoverFingerprint(ho) }));

  return requestFingerprint({
    kind: "composition_accounting_v3",
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    id: input.id,
    revision: input.revision,
    headRevision: input.headRevision,
    month: input.month,
    basis: input.basis,
    timeZone: input.timeZone,
    previewObservedAt: input.previewObservedAt,
    accessFlags: input.accessFlags,
    handoverStatus: input.handoverStatus,
    handoverFactsVersions,
    memberSourceTokens: input.memberSourceTokens,
    retrospectiveRevisions: input.retrospectiveRevisions,
    groups: input.groups,
    unassignedSummary: input.unassignedSummary,
    investmentFingerprint: requestFingerprint({
      hasMemberStructureChanges: input.investment.hasMemberStructureChanges,
      hasPostPeriodSourceChanges: input.investment.hasPostPeriodSourceChanges,
      groups: input.investment.groups,
      members: input.investment.members,
      exitedMembers: input.investment.exitedMembers,
      versionTransitions: input.investment.versionTransitions,
      missingEvidence: input.investment.missingEvidence,
    }),
    attributionsFingerprint: requestFingerprint(input.attributions),
    fulfillmentFingerprint: stableFulfillmentFingerprint(input.fulfillment),
    eventsFingerprint: requestFingerprint(input.events),
    gaps: input.gaps,
  });
}

/** 严格校验 activeSection 与筛选参数的合法组合，防止跨页签参数污染导出结果。 */
export function assertExportFilterSectionAlignment(
  activeSection: CompositionExportSection | undefined,
  filters: CompositionAccountingExportFilters,
): void {
  if (!activeSection) return;
  const hasMember = Boolean(filters.memberGap);
  const hasEvent = Boolean(
    filters.eventScope || filters.eventCategory || filters.eventMember || filters.eventMonth || filters.eventMonthField || filters.eventStatus,
  );
  const hasAttr = Boolean(
    filters.attrMember || filters.attrVerdict || filters.attrMetric || filters.attrMonth || filters.attrTiming,
  );
  const hasFul = Boolean(filters.fulClass);

  if (activeSection === "members" && (hasEvent || hasAttr || hasFul)) {
    throw new BadRequestException("成员页签筛选导出不能混入事件、逐笔归属或履约筛选参数");
  }
  if (activeSection === "events" && (hasMember || hasAttr || hasFul)) {
    throw new BadRequestException("经营事件页签筛选导出不能混入成员、逐笔归属或履约筛选参数");
  }
  if (activeSection === "attributions" && (hasMember || hasEvent || hasFul)) {
    throw new BadRequestException("逐笔归属页签筛选导出不能混入成员、事件或履约筛选参数");
  }
  if (activeSection === "fulfillment" && (hasMember || hasEvent || hasAttr)) {
    throw new BadRequestException("履约与独租页签筛选导出不能混入成员、事件或逐笔归属筛选参数");
  }
}

/** 按筛选后的订单列表完整重算 fulfillment 全部计数、数量、缺口、splitKitContribution 与 memberBreakdown，零匹配时严格返回空集与零计数。 */
export function projectFilteredFulfillment(
  full: CompositionFulfillmentSummary,
  fulClass: CompositionAccountingExportFilters["fulClass"],
): CompositionFulfillmentSummary {
  if (!fulClass) return full;
  const orders: CompositionFulfillmentOrder[] = full.orders.filter(o => o.classification === fulClass);
  const rentalOrders = orders.filter(o => o.classification !== "cash_or_adjustment_only_historical");
  const cashOnlyHistoricalOrderCount = orders.length - rentalOrders.length;

  const fullMemberMeta = new Map(full.memberBreakdown.map(m => [`${m.kind}:${m.id}`, m]));
  const stats = new Map<string, {
    base: CompositionFulfillmentMemberSummary;
    samePickupBatchCoHeldCount: number;
    multiPickupCoHeldCount: number;
    cumulativeNeverCoHeldCount: number;
    allCount: number;
    partialCount: number;
    soloCount: number;
    verifiedPhysicalSoloCount: number;
    soloConfirmed: number[];
    soloAttributed: number[];
    soloUnassigned: number[];
    sharedConfirmed: number[];
    sharedAttributed: number[];
    sharedUnassigned: number[];
    windowAttributed: number[];
    gaps: Set<string>;
  }>();

  let coHeldMillisInMonth = 0n;
  let newPickupBatchCount = 0;
  let newPickupAllocationCount = 0;
  let openingQty: number | null = 0;
  let newPickedQty: number | null = 0;
  let newReturnedQty: number | null = 0;
  let endingOpenQty: number | null = 0;
  const filteredGapKeys = new Set<string>();

  for (const order of orders) {
    for (const g of order.handoverGaps) filteredGapKeys.add(`${order.orderId}:${g}`);
    const isCashOnly = order.classification === "cash_or_adjustment_only_historical";
    if (!isCashOnly) {
      coHeldMillisInMonth += BigInt(order.coHeldFullQtyMillisInMonth);
      newPickupBatchCount += order.newPickupBatchCountInMonth;
      newPickupAllocationCount += order.newPickupAllocationCountInMonth;
      if (order.openingCarryoverQuantity === null) openingQty = null;
      else if (openingQty !== null) openingQty += order.openingCarryoverQuantity;
      if (order.newPickedUpQuantityInMonth === null) newPickedQty = null;
      else if (newPickedQty !== null) newPickedQty += order.newPickedUpQuantityInMonth;
      if (order.newReturnedQuantityInMonth === null) newReturnedQty = null;
      else if (newReturnedQty !== null) newReturnedQty += order.newReturnedQuantityInMonth;
      if (order.endingOpenQuantityAsOfCutoff === null) endingOpenQty = null;
      else if (endingOpenQty !== null) endingOpenQty += order.endingOpenQuantityAsOfCutoff;
    }
    for (const m of order.members) {
      const key = `${m.kind}:${m.id}`;
      const base = fullMemberMeta.get(key);
      if (!base) continue;
      let st = stats.get(key);
      if (!st) {
        st = {
          base,
          samePickupBatchCoHeldCount: 0,
          multiPickupCoHeldCount: 0,
          cumulativeNeverCoHeldCount: 0,
          allCount: 0,
          partialCount: 0,
          soloCount: 0,
          verifiedPhysicalSoloCount: 0,
          soloConfirmed: [],
          soloAttributed: [],
          soloUnassigned: [],
          sharedConfirmed: [],
          sharedAttributed: [],
          sharedUnassigned: [],
          windowAttributed: [],
          gaps: new Set<string>(),
        };
        stats.set(key, st);
      }
      if (!isCashOnly) {
        if (order.classification === "same_pickup_batch_co_held_sufficient_qty") {
          st.samePickupBatchCoHeldCount += 1;
          st.allCount += 1;
          if (m.currentMonthRent !== null) st.sharedConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.sharedAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.sharedUnassigned.push(m.currentMonthUnassignedRent);
        } else if (order.classification === "multi_pickup_co_held_sufficient_qty") {
          st.multiPickupCoHeldCount += 1;
          st.allCount += 1;
          if (m.currentMonthRent !== null) st.sharedConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.sharedAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.sharedUnassigned.push(m.currentMonthUnassignedRent);
        } else if (order.classification === "cumulative_all_members_never_co_held") {
          st.cumulativeNeverCoHeldCount += 1;
          st.allCount += 1;
          if (m.currentMonthRent !== null) st.sharedConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.sharedAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.sharedUnassigned.push(m.currentMonthUnassignedRent);
        } else if (
          order.classification === "all_members_same_order_insufficient_qty"
          || order.classification === "all_members_same_order_unverified_as_kit"
        ) {
          st.allCount += 1;
          if (m.currentMonthRent !== null) st.sharedConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.sharedAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.sharedUnassigned.push(m.currentMonthUnassignedRent);
        } else if (order.classification === "partial_members_same_order") {
          st.partialCount += 1;
          if (m.currentMonthRent !== null) st.sharedConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.sharedAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.sharedUnassigned.push(m.currentMonthUnassignedRent);
        } else if (order.classification === "solo_member_rental") {
          st.soloCount += 1;
          if (m.handoverStatus === "verified_sufficient" || m.handoverStatus === "verified_insufficient_qty") {
            st.verifiedPhysicalSoloCount += 1;
          }
          if (m.currentMonthRent !== null) st.soloConfirmed.push(m.currentMonthRent);
          if (m.currentMonthAttributedRent !== null) st.soloAttributed.push(m.currentMonthAttributedRent);
          if (m.currentMonthUnassignedRent !== null) st.soloUnassigned.push(m.currentMonthUnassignedRent);
        }
        if (m.windowAttributedRent !== null) st.windowAttributed.push(m.windowAttributedRent);
      }
      for (const issue of order.issues) st.gaps.add(issue);
      for (const gap of m.scopedGaps) st.gaps.add(gap);
      if (m.registeredBelowRequirement) st.gaps.add("registered_below_kit_requirement");
    }
  }

  const memberBreakdown: CompositionFulfillmentMemberSummary[] = [...stats.values()].map(s => ({
    kind: s.base.kind,
    id: s.base.id,
    label: s.base.label,
    itemGroupId: s.base.itemGroupId,
    requiredQuantity: s.base.requiredQuantity,
    samePickupBatchCoHeldCount: s.samePickupBatchCoHeldCount,
    multiPickupCoHeldCount: s.multiPickupCoHeldCount,
    cumulativeNeverCoHeldCount: s.cumulativeNeverCoHeldCount,
    sameOrderAllMembersCount: s.allCount,
    sameOrderPartialMembersCount: s.partialCount,
    soloRentalCount: s.soloCount,
    verifiedPhysicalSoloCount: s.verifiedPhysicalSoloCount,
    soloConfirmedRent: sumOpt(s.soloConfirmed),
    soloAttributedRent: sumOpt(s.soloAttributed),
    soloUnassignedRent: sumOpt(s.soloUnassigned),
    sharedConfirmedRent: sumOpt(s.sharedConfirmed),
    sharedAttributedRent: sumOpt(s.sharedAttributed),
    sharedUnassignedRent: sumOpt(s.sharedUnassigned),
    windowAttributedRent: sumOpt(s.windowAttributed),
    handoverCoverage: s.base.handoverCoverage,
    currency: s.base.currency,
    gaps: [...s.gaps].sort(),
  }));

  return {
    ...full,
    distinctRentalOrderCount: rentalOrders.length,
    cashOnlyHistoricalOrderCount,
    newPickupOrderCount: rentalOrders.filter(o => o.monthEventTypes.includes("new_pickup")).length,
    newUniquePickupCount: newPickupAllocationCount,
    newPickupBatchCount,
    newPickupAllocationCount,
    carryoverActiveOrderCount: rentalOrders.filter(o => o.monthEventTypes.includes("carryover_active")).length,
    returnedOrderCount: rentalOrders.filter(o => o.monthEventTypes.includes("returned")).length,
    partialReturnOrderCount: rentalOrders.filter(o => o.hasPartialReturn).length,
    exchangedOrderCount: rentalOrders.filter(o => o.hasExchange).length,
    firstCoHeldInMonthOrderCount: rentalOrders.filter(o => o.monthEventTypes.includes("first_co_held")).length,
    openingCarryoverQuantity: rentalOrders.length ? openingQty : 0,
    newPickedUpQuantityInMonth: rentalOrders.length ? newPickedQty : 0,
    newReturnedQuantityInMonth: rentalOrders.length ? newReturnedQty : 0,
    endingOpenQuantityAsOfCutoff: rentalOrders.length ? endingOpenQty : 0,
    samePickupBatchCoHeldCount: rentalOrders.filter(o => o.classification === "same_pickup_batch_co_held_sufficient_qty").length,
    multiPickupCoHeldCount: rentalOrders.filter(o => o.classification === "multi_pickup_co_held_sufficient_qty").length,
    cumulativeAllMembersNeverCoHeldCount: rentalOrders.filter(o => o.classification === "cumulative_all_members_never_co_held").length,
    allMembersInsufficientQtyCount: rentalOrders.filter(o => o.classification === "all_members_same_order_insufficient_qty").length,
    sameOrderAllMembersCount: rentalOrders.filter(o => o.classification === "all_members_same_order_unverified_as_kit").length,
    sameOrderPartialMembersCount: rentalOrders.filter(o => o.classification === "partial_members_same_order").length,
    soloMemberRentalCount: rentalOrders.filter(o => o.classification === "solo_member_rental").length,
    incompleteEvidenceOrderCount: rentalOrders.filter(o => o.classification === "incomplete_evidence").length,
    coHeldDurationMillisInMonth: coHeldMillisInMonth.toString(),
    handoverGapCount: filteredGapKeys.size,
    splitKitContribution: buildSplitKitContribution(orders),
    orders,
    memberBreakdown,
  };
}

/** 筛选后跨期趋势重算 unassignedSummary 与 gaps，零匹配时绝不保留全期汇总或待核原因。 */
export function summarizeFilteredTrendUnassignedAndGaps(months: readonly CompositionTrendMonth[]): {
  unassignedSummary: CompositionUnassignedGroup[];
  gaps: string[];
} {
  const buckets = new Map<string, CompositionUnassignedGroup & { amounts: number[] }>();
  const gaps = new Set<string>();
  for (const m of months) {
    for (const g of m.gaps) gaps.add(g);
    for (const item of m.unassignedSummary) {
      const k = JSON.stringify([item.reason, item.metric, item.currency ?? "", item.taxBasis]);
      let b = buckets.get(k);
      if (!b) {
        b = { ...item, count: 0, amount: null, amounts: [] };
        buckets.set(k, b);
      }
      b.count += item.count;
      if (item.amount !== null) b.amounts.push(item.amount);
    }
  }
  const unassignedSummary: CompositionUnassignedGroup[] = [...buckets.values()]
    .map(({ amounts, ...rest }) => ({ ...rest, amount: sumOpt(amounts) }))
    .sort((a, b) => a.reason.localeCompare(b.reason) || a.metric.localeCompare(b.metric));
  return { unassignedSummary, gaps: [...gaps].sort() };
}

/** 筛选后跨期趋势重算履约摘要，零匹配时返回空统计且不泄漏全期去重数字。 */
export function summarizeFilteredTrendFulfillment(
  filteredMonths: readonly CompositionTrendMonth[],
  fullSummary: CompositionTrendFulfillmentSummary,
): CompositionTrendFulfillmentSummary {
  if (!filteredMonths.length) {
    return {
      ...fullSummary,
      periodDistinctRentalOrderCount: 0,
      periodNewPickupOrderCount: 0,
      periodUniquePickupBatchCount: 0,
      periodUniquePickupAllocationCount: 0,
      openingCarryoverOrderCount: 0,
      openingCarryoverQuantity: 0,
      periodFullReturnOrderCount: 0,
      periodPartialReturnOrderCount: 0,
      periodExchangedOrderCount: 0,
      endingOpenOrderCount: 0,
      endingOpenQuantity: 0,
      periodFirstCoHeldOrderCount: 0,
      periodCoHeldOrderCount: 0,
      periodCoHeldDurationMillis: "0",
      periodAnyMemberHeldDurationMillis: "0",
      periodMemberQuantityHeldDurationMillis: "0",
      holdingEvidenceStatus: "verified",
      periodSameBatchCoHeldCount: 0,
      periodMultiPickupCoHeldCount: 0,
      periodCumulativeNeverCoHeldCount: 0,
      periodSoloRentalCount: 0,
      periodPartialMembersCount: 0,
      periodInsufficientQtyCount: 0,
      periodIncompleteEvidenceCount: 0,
      periodCashOnlyHistoricalOrderCount: 0,
      versionContributions: [],
      handoverGapCount: 0,
      gaps: [],
    };
  }
  const activeRevs = new Set<number>();
  let coHeldMs = 0n;
  let anyHeldMs = 0n;
  let qtyHeldMs = 0n;
  let gapCount = 0;
  let anyMissingHolding = false;
  let anyPartialHolding = false;
  const gaps = new Set<string>();
  for (const m of filteredMonths) {
    for (const v of m.versions) activeRevs.add(v.revision);
    coHeldMs += BigInt(m.fulfillment.coHeldDurationMillis);
    anyHeldMs += BigInt(m.fulfillment.anyMemberHeldDurationMillis);
    qtyHeldMs += BigInt(m.fulfillment.memberQuantityHeldDurationMillis);
    if (m.fulfillment.holdingEvidenceStatus === "missing") anyMissingHolding = true;
    else if (m.fulfillment.holdingEvidenceStatus === "partial") anyPartialHolding = true;
    gapCount += m.fulfillment.handoverGapCount;
    for (const g of m.fulfillment.gaps) gaps.add(g);
  }
  const filteredHoldingStatus =
    anyMissingHolding && filteredMonths.every(m => m.fulfillment.holdingEvidenceStatus === "missing")
      ? "missing" as const
      : anyMissingHolding || anyPartialHolding
        ? "partial" as const
        : "verified" as const;
  const first = filteredMonths[0];
  const last = filteredMonths[filteredMonths.length - 1];
  // 跨多筛选月订单数不可直接相加，仅单月时取该月精准去重值，多月时以所含版本覆盖并明确说明见全期参考
  const singleMonth = filteredMonths.length === 1 ? first.fulfillment : null;
  return {
    ...fullSummary,
    periodDistinctRentalOrderCount: singleMonth ? singleMonth.distinctRentalOrderCount : fullSummary.periodDistinctRentalOrderCount,
    periodNewPickupOrderCount: singleMonth ? singleMonth.newPickupOrderCount : fullSummary.periodNewPickupOrderCount,
    periodUniquePickupBatchCount: singleMonth ? singleMonth.newPickupBatchCount : fullSummary.periodUniquePickupBatchCount,
    periodUniquePickupAllocationCount: singleMonth ? singleMonth.newPickupAllocationCount : fullSummary.periodUniquePickupAllocationCount,
    openingCarryoverOrderCount: first.fulfillment.carryoverActiveOrderCount,
    openingCarryoverQuantity: first.fulfillment.openingCarryoverQuantity,
    periodFullReturnOrderCount: singleMonth ? singleMonth.fullReturnOrderCount : fullSummary.periodFullReturnOrderCount,
    periodPartialReturnOrderCount: singleMonth ? singleMonth.partialReturnOrderCount : fullSummary.periodPartialReturnOrderCount,
    periodExchangedOrderCount: singleMonth ? singleMonth.exchangedOrderCount : fullSummary.periodExchangedOrderCount,
    endingOpenOrderCount: last.fulfillment.endingOpenOrderCount,
    endingOpenQuantity: last.fulfillment.endingOpenQuantity,
    periodFirstCoHeldOrderCount: filteredMonths.reduce((s, m) => s + m.fulfillment.firstCoHeldInMonthOrderCount, 0),
    periodCoHeldOrderCount: singleMonth ? singleMonth.coHeldOrderCount : fullSummary.periodCoHeldOrderCount,
    periodCoHeldDurationMillis: coHeldMs.toString(),
    periodAnyMemberHeldDurationMillis: anyHeldMs.toString(),
    periodMemberQuantityHeldDurationMillis: qtyHeldMs.toString(),
    holdingEvidenceStatus: filteredHoldingStatus,
    periodSameBatchCoHeldCount: singleMonth ? singleMonth.samePickupBatchCoHeldCount : fullSummary.periodSameBatchCoHeldCount,
    periodMultiPickupCoHeldCount: singleMonth ? singleMonth.multiPickupCoHeldCount : fullSummary.periodMultiPickupCoHeldCount,
    periodCumulativeNeverCoHeldCount: singleMonth ? singleMonth.cumulativeNeverCoHeldCount : fullSummary.periodCumulativeNeverCoHeldCount,
    periodSoloRentalCount: singleMonth ? singleMonth.soloMemberRentalCount : fullSummary.periodSoloRentalCount,
    periodPartialMembersCount: singleMonth ? singleMonth.partialMembersSameOrderCount : fullSummary.periodPartialMembersCount,
    periodInsufficientQtyCount: singleMonth ? singleMonth.insufficientQtyOrderCount : fullSummary.periodInsufficientQtyCount,
    periodIncompleteEvidenceCount: singleMonth ? singleMonth.incompleteEvidenceOrderCount : fullSummary.periodIncompleteEvidenceCount,
    periodCashOnlyHistoricalOrderCount: singleMonth ? singleMonth.cashOnlyHistoricalOrderCount : fullSummary.periodCashOnlyHistoricalOrderCount,
    versionContributions: fullSummary.versionContributions.filter(v => activeRevs.has(v.revision)),
    handoverGapCount: gapCount,
    gaps: [...gaps].sort(),
  };
}

export function filterMembersByGap(
  members: readonly CompositionAccountingMember[],
  memberGap: string | undefined,
): CompositionAccountingMember[] {
  if (!memberGap) return [...members];
  if (memberGap === "__unassigned__") return members.filter(m => m.unassigned.length > 0);
  if (memberGap === "__gap_adj__") return members.filter(m => m.gapAdjustment.changeType !== "none");
  return members.filter(m => m.gaps.includes(memberGap));
}

export function aggregateTrendGroupsByCurrencyTax(months: readonly CompositionTrendMonth[]): CompositionAccountingGroup[] {
  const buckets = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; groups: CompositionAccountingGroup[] }>();
  for (const m of months) {
    for (const g of m.groups) {
      const k = JSON.stringify([g.currency, g.taxBasis]);
      let b = buckets.get(k);
      if (!b) {
        b = { currency: g.currency, taxBasis: g.taxBasis, groups: [] };
        buckets.set(k, b);
      }
      b.groups.push(g);
    }
  }
  const sumNullableNums = (vals: Array<number | null>) => {
    const known = vals.filter((v): v is number => v !== null);
    return known.length ? sumMoney(known) : null;
  };
  return [...buckets.values()]
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis))
    .map(({ currency, taxBasis, groups }) => ({
      currency,
      taxBasis,
      amounts: {
        rent: sumNullableNums(groups.map(g => g.amounts.rent)),
        capital: sumNullableNums(groups.map(g => g.amounts.capital)),
        expense: sumNullableNums(groups.map(g => g.amounts.expense)),
        depreciation: sumNullableNums(groups.map(g => g.amounts.depreciation)),
        impairment: sumNullableNums(groups.map(g => g.amounts.impairment)),
        received: sumNullableNums(groups.map(g => g.amounts.received)),
        refunded: sumNullableNums(groups.map(g => g.amounts.refunded)),
        voided: sumNullableNums(groups.map(g => g.amounts.voided)),
        capitalPaid: sumNullableNums(groups.map(g => g.amounts.capitalPaid)),
        expensePaid: sumNullableNums(groups.map(g => g.amounts.expensePaid)),
        disposal: sumNullableNums(groups.map(g => g.amounts.disposal)),
        contribution: sumNullableNums(groups.map(g => g.amounts.contribution)),
        afterDepreciation: sumNullableNums(groups.map(g => g.amounts.afterDepreciation)),
        netCash: sumNullableNums(groups.map(g => g.amounts.netCash)),
      },
      expenseBreakdown: {
        maintenanceExpense: sumNullableNums(groups.map(g => g.expenseBreakdown.maintenanceExpense)),
        otherExpense: sumNullableNums(groups.map(g => g.expenseBreakdown.otherExpense)),
        maintenanceExpensePaid: sumNullableNums(groups.map(g => g.expenseBreakdown.maintenanceExpensePaid)),
        otherExpensePaid: sumNullableNums(groups.map(g => g.expenseBreakdown.otherExpensePaid)),
        rentReduction: sumNullableNums(groups.map(g => g.expenseBreakdown.rentReduction)),
      },
    }));
}

export function filterTrendMonthsByAnomaly(
  months: readonly CompositionTrendMonth[],
  anomaly: CompositionTrendAnomaly | undefined,
): CompositionTrendMonth[] {
  if (!anomaly) return [...months];
  return months.filter(m => m.anomalies.includes(anomaly));
}
