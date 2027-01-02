/**
 * 固定组合换件前后经营效果对比与拆套独租/共同出租经营贡献分析纯领域模块（REX-ALC-01 / 04 / 06）。
 * 1. 拆套独租与共同出租六类贡献（buildSplitKitContribution）：
 *    - 彻底废弃首领到末还跨度估算，直接汇总真实交接半开区间并集（anyMemberHeldMillisInMonth）、
 *      全员足量共持时长（coHeldFullQtyMillisInMonth）与成员件时（memberQuantityHeldMillisInMonth），
 *      严格区分真实零、部分覆盖与缺证（全缺证时返回 null，绝不把缺证当零）；
 *    - 彻底移除按单成员单一税口径映射，直接消费每笔订单成员按原凭证税口径拆分的 financialsByTaxBasis，
 *      防止养护单与订单租金等不同税口径原笔串组；
 *    - 主分类五类严格互斥，跨维度（同单含非本组合设备）显式标记 isCrossCutDimension = true 不可相加；
 *    - 存在资金时序缺失成员时，完整 netCash 严格保持 null，已核子集净实收单列 verifiedPartialNetCash，不以部分财务覆盖冒充完整净额。
 * 2. 换件前后经营效果对比（buildCompositionSwapComparison）：
 *    - 展示有效经营天数、可信覆盖天数、明确折算分母、全量财务指标（租金、养护费用、其他经营费用、经营贡献、折旧后贡献、实收、实退、净现金、资本投入与实付、处置回款）及履约指标（共持、任一成员持有与件时）；
 *    - 观察期不等长、过短、缺口或存在待归属时，保留两侧可核原值并显式标注不可折算/不可比原因，绝不依据缺失或残缺覆盖计算增益，绝不将差额解释为换件因果收益。
 */
import { roundRatio, sumMoney } from "./money";
import type {
  CompositionAccountingGroup,
  CompositionFinancialCoverageStatus,
  CompositionFulfillmentOrder,
  CompositionHoldingEvidenceStatus,
  CompositionMemberChange,
  CompositionMoneyComparison,
  CompositionRevisionOperatingSummary,
  CompositionSplitKitCategory,
  CompositionSplitKitContributionCurrency,
  CompositionSplitKitContributionGroup,
  CompositionTaxBasis,
  CompositionUnassignedMetricBucket,
} from "./composition-accounting";
import { compareCompositionMoney } from "./composition-accounting";

function sumOpt(values: readonly number[]): number | null {
  return values.length ? sumMoney([...values]) : null;
}

function roundMoney2(value: number): number {
  return Math.round(value * 100) / 100;
}

const BENIGN_REVISION_GAPS = new Set(["no_entries", "not_closed"]);

const SPLIT_KIT_NOTES: Record<CompositionSplitKitCategory, string> = {
  verified_solo_member_rental:
    "仅单一组合成员在本订单内有可核出租或交接记录；金额仅汇总该成员原凭证份额，不重复计入整单其他设备。",
  partial_members_same_order:
    "同一订单包含多名但非全部组合成员；仅汇总本组合相关成员份额，不自动等同整套交易。",
  all_members_full_qty_co_held:
    "同一订单全部必要成员形成持续时长大于零的足量共同持有；原履约单未登记组合身份，仍区别于明确整套交付。",
  all_members_cumulative_never_co_held:
    "同一订单虽累计出现全部成员，但各成员持有区间从未同时足量重合（如先借后还再借其他件）。",
  mixed_order_with_non_composition_items:
    "跨维度观察：同单同时包含组合成员与其他非本组合设备（与上方主分类存在重叠，汇总时请勿跨类重复相加）。",
  incomplete_or_unassigned:
    "包含交接冲突、证据不完整、实领不足或整单缺交接凭据的订单，对应待核金额已按指标、币种与税口径分列。",
};

function primaryCategoryOf(order: CompositionFulfillmentOrder): CompositionSplitKitCategory | null {
  if (order.classification === "cash_or_adjustment_only_historical") return null;
  if (
    order.classification === "explicit_whole_kit_handover"
    || order.classification === "same_pickup_batch_co_held_sufficient_qty"
    || order.classification === "multi_pickup_co_held_sufficient_qty"
  ) {
    return "all_members_full_qty_co_held";
  }
  if (order.classification === "cumulative_all_members_never_co_held") {
    return "all_members_cumulative_never_co_held";
  }
  if (order.classification === "partial_members_same_order") {
    return "partial_members_same_order";
  }
  if (order.classification === "solo_member_rental") {
    return "verified_solo_member_rental";
  }
  return "incomplete_or_unassigned";
}

/**
 * 构建拆套独租与共同出租六类经营贡献分析。
 * - 直接按订单成员原凭证税口径明细 financialsByTaxBasis 聚合，彻底杜绝单成员单一税口径串组；
 * - 持有时长全部取自半开交接区间并集（排除全还再领空档，不重复计多成员重叠），并与成员件时严格分列；
 * - 任一成员份额缺少资金时序依据时，该币种税口径组完整 netCash 严格置 null，已核子集单列 verifiedPartialNetCash。
 */
export function buildSplitKitContribution(
  orders: readonly CompositionFulfillmentOrder[],
): CompositionSplitKitContributionGroup[] {
  type CurrencyAcc = {
    currency: string | null;
    taxBasis: CompositionTaxBasis;
    memberShareCount: number;
    rentKnownCount: number;
    cashKnownCount: number;
    missingCashCount: number;
    confirmedRents: number[];
    attributedRents: number[];
    received: number[];
    refunded: number[];
    voided: number[];
    netCashValues: number[];
    unassigned: Map<string, {
      metric: CompositionUnassignedMetricBucket["metric"];
      currency: string | null;
      taxBasis: CompositionTaxBasis;
      reason: string;
      count: number;
      amounts: number[];
    }>;
  };
  type BucketAcc = {
    category: CompositionSplitKitCategory;
    isCrossCutDimension: boolean;
    orderIds: string[];
    coHeldMillis: bigint;
    anyMemberHeldMillis: bigint;
    memberQuantityHeldMillis: bigint;
    verifiedHoldingOrderCount: number;
    partialHoldingOrderCount: number;
    missingHoldingOrderCount: number;
    currencies: Map<string, CurrencyAcc>;
  };

  const categories: Array<{ category: CompositionSplitKitCategory; isCrossCut: boolean }> = [
    { category: "verified_solo_member_rental", isCrossCut: false },
    { category: "partial_members_same_order", isCrossCut: false },
    { category: "all_members_full_qty_co_held", isCrossCut: false },
    { category: "all_members_cumulative_never_co_held", isCrossCut: false },
    { category: "mixed_order_with_non_composition_items", isCrossCut: true },
    { category: "incomplete_or_unassigned", isCrossCut: false },
  ];

  const buckets = new Map<CompositionSplitKitCategory, BucketAcc>();
  for (const item of categories) {
    buckets.set(item.category, {
      category: item.category,
      isCrossCutDimension: item.isCrossCut,
      orderIds: [],
      coHeldMillis: 0n,
      anyMemberHeldMillis: 0n,
      memberQuantityHeldMillis: 0n,
      verifiedHoldingOrderCount: 0,
      partialHoldingOrderCount: 0,
      missingHoldingOrderCount: 0,
      currencies: new Map(),
    });
  }

  const ensureCurrencyAcc = (bucket: BucketAcc, currency: string | null, taxBasis: CompositionTaxBasis): CurrencyAcc => {
    const curKey = JSON.stringify([currency ?? "", taxBasis]);
    let curAcc = bucket.currencies.get(curKey);
    if (!curAcc) {
      curAcc = {
        currency,
        taxBasis,
        memberShareCount: 0,
        rentKnownCount: 0,
        cashKnownCount: 0,
        missingCashCount: 0,
        confirmedRents: [],
        attributedRents: [],
        received: [],
        refunded: [],
        voided: [],
        netCashValues: [],
        unassigned: new Map(),
      };
      bucket.currencies.set(curKey, curAcc);
    }
    return curAcc;
  };

  const addUnassignedBucket = (
    curAcc: CurrencyAcc,
    item: CompositionUnassignedMetricBucket,
  ) => {
    const uk = JSON.stringify([item.metric, item.currency ?? "", item.taxBasis, item.reason]);
    let ub = curAcc.unassigned.get(uk);
    if (!ub) {
      ub = {
        metric: item.metric,
        currency: item.currency,
        taxBasis: item.taxBasis,
        reason: item.reason,
        count: 0,
        amounts: [],
      };
      curAcc.unassigned.set(uk, ub);
    }
    ub.count += item.count;
    if (item.amount !== null) ub.amounts.push(item.amount);
  };

  const addOrderToBucket = (bucket: BucketAcc, order: CompositionFulfillmentOrder) => {
    bucket.orderIds.push(order.orderId);
    bucket.coHeldMillis += BigInt(order.coHeldFullQtyMillisInMonth);

    if (order.holdingEvidenceStatus === "verified") {
      bucket.verifiedHoldingOrderCount += 1;
      if (order.anyMemberHeldMillisInMonth !== null) {
        bucket.anyMemberHeldMillis += BigInt(order.anyMemberHeldMillisInMonth);
      }
      if (order.memberQuantityHeldMillisInMonth !== null) {
        bucket.memberQuantityHeldMillis += BigInt(order.memberQuantityHeldMillisInMonth);
      }
    } else if (order.holdingEvidenceStatus === "partial") {
      bucket.partialHoldingOrderCount += 1;
      if (order.anyMemberHeldMillisInMonth !== null) {
        bucket.anyMemberHeldMillis += BigInt(order.anyMemberHeldMillisInMonth);
      }
      if (order.memberQuantityHeldMillisInMonth !== null) {
        bucket.memberQuantityHeldMillis += BigInt(order.memberQuantityHeldMillisInMonth);
      }
    } else {
      bucket.missingHoldingOrderCount += 1;
    }

    for (const member of order.members) {
      const taxRows = member.financialsByTaxBasis;
      if (taxRows.length > 0) {
        for (const tbRow of taxRows) {
          const curAcc = ensureCurrencyAcc(bucket, order.currency, tbRow.taxBasis);
          curAcc.memberShareCount += 1;
          if (tbRow.confirmedRent !== null) {
            curAcc.rentKnownCount += 1;
            curAcc.confirmedRents.push(tbRow.confirmedRent);
          }
          if (tbRow.attributedRent !== null) curAcc.attributedRents.push(tbRow.attributedRent);
          if (tbRow.cashTimingUnknown) {
            curAcc.missingCashCount += 1;
          } else {
            curAcc.cashKnownCount += 1;
            if (tbRow.receivedCash !== null) curAcc.received.push(tbRow.receivedCash);
            if (tbRow.refundedCash !== null) curAcc.refunded.push(tbRow.refundedCash);
            if (tbRow.voidedCash !== null) curAcc.voided.push(tbRow.voidedCash);
            if (tbRow.netCash !== null) curAcc.netCashValues.push(tbRow.netCash);
          }
          for (const u of tbRow.unassignedByMetric) {
            addUnassignedBucket(curAcc, u);
          }
        }
      } else {
        // 无任何已确认/待归属财务分录的纯交接订单：仅计入 unspecified 占位份额，不凭空补零净额。
        const curAcc = ensureCurrencyAcc(bucket, order.currency, "unspecified");
        curAcc.memberShareCount += 1;
        curAcc.missingCashCount += 1;
        for (const u of member.windowUnassignedByMetric) {
          const targetAcc = ensureCurrencyAcc(bucket, u.currency ?? order.currency, u.taxBasis);
          addUnassignedBucket(targetAcc, u);
        }
      }
    }
  };

  for (const order of orders) {
    const primary = primaryCategoryOf(order);
    if (!primary) continue;
    addOrderToBucket(buckets.get(primary)!, order);
    if (order.hasNonCompositionLines) {
      addOrderToBucket(buckets.get("mixed_order_with_non_composition_items")!, order);
    }
  }

  return categories.map(({ category }) => {
    const acc = buckets.get(category)!;
    const totalOrders = acc.orderIds.length;
    const holdingEvidenceStatus: CompositionHoldingEvidenceStatus =
      totalOrders === 0
        ? "verified"
        : acc.verifiedHoldingOrderCount === totalOrders
          ? "verified"
          : acc.missingHoldingOrderCount === totalOrders
            ? "missing"
            : "partial";
    const observedAnyMemberHeldMillis =
      holdingEvidenceStatus === "missing" ? null : acc.anyMemberHeldMillis.toString();
    const observedMemberQuantityHeldMillis =
      holdingEvidenceStatus === "missing" ? null : acc.memberQuantityHeldMillis.toString();

    const currencies: CompositionSplitKitContributionCurrency[] = [...acc.currencies.values()]
      .sort((a, b) => (a.currency ?? "").localeCompare(b.currency ?? "") || a.taxBasis.localeCompare(b.taxBasis))
      .map(c => {
        const unassignedByMetric = [...c.unassigned.values()]
          .map(u => ({
            metric: u.metric,
            currency: u.currency,
            taxBasis: u.taxBasis,
            reason: u.reason,
            count: u.count,
            amount: sumOpt(u.amounts),
          }))
          .sort((a, b) => a.metric.localeCompare(b.metric) || a.reason.localeCompare(b.reason));

        const hasPartialOrMissingCash = c.missingCashCount > 0;
        const hasAnyKnownFinancial = c.rentKnownCount > 0 || c.cashKnownCount > 0;
        const hasCompleteCoverage =
          c.memberShareCount > 0
          && !hasPartialOrMissingCash
          && c.rentKnownCount === c.memberShareCount
          && unassignedByMetric.length === 0;
        const financialCoverageStatus: CompositionFinancialCoverageStatus = hasCompleteCoverage
          ? "complete"
          : hasAnyKnownFinancial
            ? "partial"
            : "missing";

        const rawNetCashSum = sumOpt(c.netCashValues);
        return {
          currency: c.currency,
          taxBasis: c.taxBasis,
          memberShareCount: c.memberShareCount,
          rentKnownCount: c.rentKnownCount,
          cashKnownCount: c.cashKnownCount,
          missingCashCount: c.missingCashCount,
          financialCoverageStatus,
          confirmedRent: sumOpt(c.confirmedRents),
          attributedRent: sumOpt(c.attributedRents),
          receivedCash: hasPartialOrMissingCash ? null : sumOpt(c.received),
          refundedCash: hasPartialOrMissingCash ? null : sumOpt(c.refunded),
          voidedCash: hasPartialOrMissingCash ? null : sumOpt(c.voided),
          netCash: hasPartialOrMissingCash ? null : rawNetCashSum,
          verifiedPartialNetCash: hasPartialOrMissingCash ? rawNetCashSum : null,
          unassignedByMetric,
        };
      });

    return {
      category,
      isCrossCutDimension: acc.isCrossCutDimension,
      orderCount: totalOrders,
      holdingEvidenceStatus,
      verifiedHoldingOrderCount: acc.verifiedHoldingOrderCount,
      partialHoldingOrderCount: acc.partialHoldingOrderCount,
      missingHoldingOrderCount: acc.missingHoldingOrderCount,
      observedCoHeldMillis: acc.coHeldMillis.toString(),
      observedHoldingMillis: observedAnyMemberHeldMillis ?? "0",
      observedAnyMemberHeldMillis,
      observedMemberQuantityHeldMillis,
      orderIds: acc.orderIds,
      currencies,
      attributionNote: SPLIT_KIT_NOTES[category],
    };
  });
}

export type CompositionSwapNormalizationStatus =
  | "comparable"
  | "blocked_incomplete_coverage"
  | "blocked_short_window"
  | "blocked_missing_value";

export interface CompositionSwapMetricDelta {
  raw: CompositionMoneyComparison;
  baseAmount: number | null;
  targetAmount: number | null;
  denominatorDays: { base: number; target: number };
  normalizationStatus: CompositionSwapNormalizationStatus;
  /** 仅当两侧均具备非空原值、有效经营天数 >= 1 且可信覆盖完整无待核缺口时才计算每 30 天折算差额；缺证绝不推算增益。 */
  per30DayBase: number | null;
  per30DayTarget: number | null;
  per30DayDelta: number | null;
}

export interface CompositionSwapCurrencyComparison {
  currency: string;
  taxBasis: CompositionTaxBasis;
  rent: CompositionSwapMetricDelta;
  maintenanceExpense: CompositionSwapMetricDelta;
  otherExpense: CompositionSwapMetricDelta;
  contribution: CompositionSwapMetricDelta;
  afterDepreciation: CompositionSwapMetricDelta;
  received: CompositionSwapMetricDelta;
  refunded: CompositionSwapMetricDelta;
  netCash: CompositionSwapMetricDelta;
  capitalConfirmed: CompositionSwapMetricDelta;
  capitalPaid: CompositionSwapMetricDelta;
  disposalNetReceived: CompositionSwapMetricDelta;
}

export interface CompositionSwapComparison {
  baseRevision: number;
  targetRevision: number;
  baseLabel: string;
  targetLabel: string;
  baseDays: number;
  targetDays: number;
  baseTrustedDays: number;
  targetTrustedDays: number;
  equalDuration: boolean;
  durationRatio: number | null;
  normalizationAllowed: boolean;
  normalizationBlockedReasons: string[];
  memberChanges: CompositionMemberChange[];
  fulfillmentDelta: {
    comparable: boolean;
    normalizationAllowed: boolean;
    baseDistinctOrders: number;
    targetDistinctOrders: number;
    baseCoHeldOrders: number;
    targetCoHeldOrders: number;
    baseCoHeldMillis: string;
    targetCoHeldMillis: string;
    baseAnyMemberHeldMillis: string;
    targetAnyMemberHeldMillis: string;
    baseMemberQuantityHeldMillis: string;
    targetMemberQuantityHeldMillis: string;
    baseCoHeldHoursPer30Days: number | null;
    targetCoHeldHoursPer30Days: number | null;
    baseSoloOrders: number;
    targetSoloOrders: number;
    basePartialOrders: number;
    targetPartialOrders: number;
    baseNeverCoHeldOrders: number;
    targetNeverCoHeldOrders: number;
  };
  currencies: CompositionSwapCurrencyComparison[];
  comparabilityWarnings: string[];
  nonCausalityNote: string;
}

function buildSwapMetricDelta(
  baseVal: number | null | undefined,
  targetVal: number | null | undefined,
  baseDays: number,
  targetDays: number,
  trustedCoverageComplete: boolean,
): CompositionSwapMetricDelta {
  const raw = compareCompositionMoney(baseVal, targetVal);
  const b = baseVal ?? null;
  const t = targetVal ?? null;
  const denominatorDays = { base: baseDays, target: targetDays };

  if (raw.status !== "comparable" || b === null || t === null) {
    return {
      raw,
      baseAmount: b,
      targetAmount: t,
      denominatorDays,
      normalizationStatus: "blocked_missing_value",
      per30DayBase: null,
      per30DayTarget: null,
      per30DayDelta: null,
    };
  }
  if (baseDays < 1 || targetDays < 1) {
    return {
      raw,
      baseAmount: b,
      targetAmount: t,
      denominatorDays,
      normalizationStatus: "blocked_short_window",
      per30DayBase: null,
      per30DayTarget: null,
      per30DayDelta: null,
    };
  }
  if (!trustedCoverageComplete) {
    return {
      raw,
      baseAmount: b,
      targetAmount: t,
      denominatorDays,
      normalizationStatus: "blocked_incomplete_coverage",
      per30DayBase: null,
      per30DayTarget: null,
      per30DayDelta: null,
    };
  }

  const per30DayBase = roundMoney2((b / baseDays) * 30);
  const per30DayTarget = roundMoney2((t / targetDays) * 30);
  const per30DayDelta = sumMoney([per30DayTarget, -per30DayBase]);
  return {
    raw,
    baseAmount: b,
    targetAmount: t,
    denominatorDays,
    normalizationStatus: "comparable",
    per30DayBase,
    per30DayTarget,
    per30DayDelta,
  };
}

function diffRevisionMemberKeys(
  base: CompositionRevisionOperatingSummary,
  target: CompositionRevisionOperatingSummary,
): CompositionMemberChange[] {
  const prevMap = new Map(base.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const nextMap = new Map(target.memberKeys.map(m => [`${m.kind}:${m.id}`, m]));
  const changes: CompositionMemberChange[] = [];
  for (const [k, item] of nextMap) {
    const prev = prevMap.get(k);
    if (!prev) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "added",
        previousQuantity: null,
        currentQuantity: item.quantity,
      });
    } else if (prev.quantity !== item.quantity) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "quantity_changed",
        previousQuantity: prev.quantity,
        currentQuantity: item.quantity,
      });
    } else {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "retained",
        previousQuantity: prev.quantity,
        currentQuantity: item.quantity,
      });
    }
  }
  for (const [k, item] of prevMap) {
    if (!nextMap.has(k)) {
      changes.push({
        kind: item.kind,
        id: item.id,
        label: item.label,
        unit: item.unit,
        change: "removed",
        previousQuantity: item.quantity,
        currentQuantity: null,
      });
    }
  }
  return changes;
}

/** 严谨对比任意两个组合版本的换件前后经营表现（严格校验可信覆盖天数与折算分母，缺证保留原值不推算增益，明确非因果边界）。 */
export function buildCompositionSwapComparison(
  base: CompositionRevisionOperatingSummary,
  target: CompositionRevisionOperatingSummary,
): CompositionSwapComparison {
  const baseDays = base.effectiveOperatingDays;
  const targetDays = target.effectiveOperatingDays;
  const equalDuration = Math.abs(baseDays - targetDays) <= 0.5;
  const durationRatio = baseDays > 0 ? roundRatio(targetDays / baseDays) : null;

  const baseHardGaps = base.gaps.filter(g => !BENIGN_REVISION_GAPS.has(g));
  const targetHardGaps = target.gaps.filter(g => !BENIGN_REVISION_GAPS.has(g));

  const warnings: string[] = [];
  const normalizationBlockedReasons: string[] = [];
  if (!equalDuration) warnings.push("unequal_operating_duration");
  if (baseDays < 7 || targetDays < 7) warnings.push("short_observation_window");
  if (baseDays < 1 || targetDays < 1) normalizationBlockedReasons.push("effective_duration_below_one_day");
  if (base.trustedCoverageDays < baseDays || target.trustedCoverageDays < targetDays) {
    warnings.push("partial_trusted_coverage_days");
    normalizationBlockedReasons.push("partial_trusted_coverage_days");
  }
  if (baseHardGaps.length > 0 || targetHardGaps.length > 0) {
    warnings.push("missing_history_or_gaps");
    normalizationBlockedReasons.push("missing_history_or_gaps");
  }
  if (base.unassignedCount > 0 || target.unassignedCount > 0) {
    warnings.push("unassigned_entries_present");
    normalizationBlockedReasons.push("unassigned_entries_present");
  }
  if (
    base.fulfillment.handoverStatus !== "loaded"
    || target.fulfillment.handoverStatus !== "loaded"
    || base.fulfillment.holdingEvidenceStatus !== "verified"
    || target.fulfillment.holdingEvidenceStatus !== "verified"
  ) {
    warnings.push("handover_coverage_limited");
  }

  const baseCurrencies = new Set(base.groups.map(g => g.currency));
  const targetCurrencies = new Set(target.groups.map(g => g.currency));
  const allCurrencies = new Set([...baseCurrencies, ...targetCurrencies]);
  if (allCurrencies.size > 1 || baseCurrencies.size !== targetCurrencies.size || [...baseCurrencies].some(c => !targetCurrencies.has(c))) {
    warnings.push("currency_scope_differs");
  }

  const baseTaxBases = new Set(base.groups.map(g => g.taxBasis));
  const targetTaxBases = new Set(target.groups.map(g => g.taxBasis));
  if (baseTaxBases.size !== targetTaxBases.size || [...baseTaxBases].some(tb => !targetTaxBases.has(tb))) {
    warnings.push("tax_basis_scope_differs");
  }

  const trustedCoverageComplete = normalizationBlockedReasons.length === 0;

  const groupMap = new Map<string, { currency: string; taxBasis: CompositionTaxBasis; base?: CompositionAccountingGroup; target?: CompositionAccountingGroup }>();
  for (const g of base.groups) {
    const k = `${g.currency}/${g.taxBasis}`;
    groupMap.set(k, { currency: g.currency, taxBasis: g.taxBasis, base: g });
  }
  for (const g of target.groups) {
    const k = `${g.currency}/${g.taxBasis}`;
    const existing = groupMap.get(k);
    if (existing) existing.target = g;
    else groupMap.set(k, { currency: g.currency, taxBasis: g.taxBasis, target: g });
  }

  const currencies: CompositionSwapCurrencyComparison[] = [...groupMap.values()]
    .sort((a, b) => a.currency.localeCompare(b.currency) || a.taxBasis.localeCompare(b.taxBasis))
    .map(({ currency, taxBasis, base: bg, target: tg }) => ({
      currency,
      taxBasis,
      rent: buildSwapMetricDelta(bg?.amounts.rent, tg?.amounts.rent, baseDays, targetDays, trustedCoverageComplete),
      maintenanceExpense: buildSwapMetricDelta(bg?.expenseBreakdown.maintenanceExpense, tg?.expenseBreakdown.maintenanceExpense, baseDays, targetDays, trustedCoverageComplete),
      otherExpense: buildSwapMetricDelta(bg?.expenseBreakdown.otherExpense, tg?.expenseBreakdown.otherExpense, baseDays, targetDays, trustedCoverageComplete),
      contribution: buildSwapMetricDelta(bg?.amounts.contribution, tg?.amounts.contribution, baseDays, targetDays, trustedCoverageComplete),
      afterDepreciation: buildSwapMetricDelta(bg?.amounts.afterDepreciation, tg?.amounts.afterDepreciation, baseDays, targetDays, trustedCoverageComplete),
      received: buildSwapMetricDelta(bg?.amounts.received, tg?.amounts.received, baseDays, targetDays, trustedCoverageComplete),
      refunded: buildSwapMetricDelta(bg?.amounts.refunded, tg?.amounts.refunded, baseDays, targetDays, trustedCoverageComplete),
      netCash: buildSwapMetricDelta(bg?.amounts.netCash, tg?.amounts.netCash, baseDays, targetDays, trustedCoverageComplete),
      capitalConfirmed: buildSwapMetricDelta(bg?.amounts.capital, tg?.amounts.capital, baseDays, targetDays, false),
      capitalPaid: buildSwapMetricDelta(bg?.amounts.capitalPaid, tg?.amounts.capitalPaid, baseDays, targetDays, false),
      disposalNetReceived: buildSwapMetricDelta(bg?.amounts.disposal, tg?.amounts.disposal, baseDays, targetDays, false),
    }));

  const fulfillmentComparable =
    base.fulfillment.handoverStatus === "loaded" && target.fulfillment.handoverStatus === "loaded";
  const fulfillmentNormalizationAllowed =
    fulfillmentComparable
    && base.fulfillment.holdingEvidenceStatus === "verified"
    && target.fulfillment.holdingEvidenceStatus === "verified"
    && baseDays >= 1
    && targetDays >= 1;
  const baseCoHeldHoursPer30Days = fulfillmentNormalizationAllowed
    ? roundMoney2((Number(BigInt(base.fulfillment.coHeldDurationMillis)) / 3_600_000 / baseDays) * 30)
    : null;
  const targetCoHeldHoursPer30Days = fulfillmentNormalizationAllowed
    ? roundMoney2((Number(BigInt(target.fulfillment.coHeldDurationMillis)) / 3_600_000 / targetDays) * 30)
    : null;

  return {
    baseRevision: base.revision,
    targetRevision: target.revision,
    baseLabel: base.label,
    targetLabel: target.label,
    baseDays,
    targetDays,
    baseTrustedDays: base.trustedCoverageDays,
    targetTrustedDays: target.trustedCoverageDays,
    equalDuration,
    durationRatio,
    normalizationAllowed: trustedCoverageComplete,
    normalizationBlockedReasons: [...new Set(normalizationBlockedReasons)],
    memberChanges: diffRevisionMemberKeys(base, target),
    fulfillmentDelta: {
      comparable: fulfillmentComparable,
      normalizationAllowed: fulfillmentNormalizationAllowed,
      baseDistinctOrders: base.fulfillment.distinctRentalOrderCount,
      targetDistinctOrders: target.fulfillment.distinctRentalOrderCount,
      baseCoHeldOrders: base.fulfillment.coHeldOrderCount,
      targetCoHeldOrders: target.fulfillment.coHeldOrderCount,
      baseCoHeldMillis: base.fulfillment.coHeldDurationMillis,
      targetCoHeldMillis: target.fulfillment.coHeldDurationMillis,
      baseAnyMemberHeldMillis: base.fulfillment.anyMemberHeldDurationMillis,
      targetAnyMemberHeldMillis: target.fulfillment.anyMemberHeldDurationMillis,
      baseMemberQuantityHeldMillis: base.fulfillment.memberQuantityHeldDurationMillis,
      targetMemberQuantityHeldMillis: target.fulfillment.memberQuantityHeldDurationMillis,
      baseCoHeldHoursPer30Days,
      targetCoHeldHoursPer30Days,
      baseSoloOrders: base.fulfillment.soloRentalOrderCount,
      targetSoloOrders: target.fulfillment.soloRentalOrderCount,
      basePartialOrders: base.fulfillment.partialMembersOrderCount,
      targetPartialOrders: target.fulfillment.partialMembersOrderCount,
      baseNeverCoHeldOrders: base.fulfillment.cumulativeNeverCoHeldCount,
      targetNeverCoHeldOrders: target.fulfillment.cumulativeNeverCoHeldCount,
    },
    currencies,
    comparabilityWarnings: [...new Set(warnings)],
    nonCausalityNote:
      "换件前后对比仅客观展示不同组合版本有效期间的真实经营与履约变化，不将观察到的增减直接解释为更换某一成员所创造的因果收益。",
  };
}
