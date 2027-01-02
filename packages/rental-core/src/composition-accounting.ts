/** GET /api/rental/v1/fixed-compositions/{id}/accounting?revision=1&month=YYYY-MM&basis=current
 * GET /api/rental/v1/fixed-compositions/{id}/accounting/export?revision=1&month=YYYY-MM&basis=current&previewToken=...
 * GET /api/rental/v1/fixed-compositions/{id}/accounting/trend?fromMonth=YYYY-MM&throughMonth=YYYY-MM&basis=current
 * GET /api/rental/v1/fixed-compositions/{id}/accounting/trend/export?fromMonth=YYYY-MM&throughMonth=YYYY-MM&basis=current&previewToken=...
 * revision 取原 register / revise 事件的 after.revision。close 只终止上一版，不新增一份经营金额。
 * 只汇总 groups；成员级汇总与组合汇总来自同一组已归属明细，禁止再把组合与成员叠加计收。
 * 严格区分成员完整生命周期经营、组合有效期间经营与组合有据现金回本三种口径；
 * 整套现金回本仅使用可证明归属于该组合的投入与实际资金事件，绝不混入组套前、离组后或组合关闭后的独立经营收支。
 */
import { z } from "zod";
import { ASSET_REPORT_BASES } from "./asset-accounting-report";
import { ASSET_PERIOD_METRICS, periodMonth, type AssetPayback, type AssetPeriodAmounts, type AssetPeriodEntry, type AssetPeriodMetric } from "./asset-accounting-period";
import type { CompositionMemberSource } from "./fixed-compositions";
import { roundRatio, sumMoney } from "./money";

const previewTokenSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const optionalFilterToken = z.string().min(1).max(200).optional();
const optionalIsoDateTime = z.string().datetime({ offset: true }).optional();

export const COMPOSITION_ACCOUNTING_GAPS = ["outside_interval", "partial_quantity", "source_changed", "source_conflict", "membership_unverified",
  "service_interval_unverified", "crosses_revision", "currency_missing", "not_closed", "adjustment_pending", "no_entries"] as const;
export type CompositionAccountingGap = typeof COMPOSITION_ACCOUNTING_GAPS[number];
export const COMPOSITION_TAX_BASES = ["tax_included", "tax_excluded", "exempt", "unspecified"] as const;
export type CompositionTaxBasis = typeof COMPOSITION_TAX_BASES[number];
export const COMPOSITION_MEMBER_CHANGES = ["added", "removed", "quantity_changed", "retained"] as const;
export type CompositionMemberChangeKind = typeof COMPOSITION_MEMBER_CHANGES[number];
export const COMPOSITION_VERSION_ENDINGS = ["active", "revise", "close"] as const;
export type CompositionVersionEnding = typeof COMPOSITION_VERSION_ENDINGS[number];

export const COMPOSITION_SNAPSHOT_MODES = [
  "recomputed_current",
  "frozen_closed_snapshot",
  "frozen_adjusted_snapshot",
  "recomputed_recorded",
] as const;
export type CompositionSnapshotMode = typeof COMPOSITION_SNAPSHOT_MODES[number];

export const COMPOSITION_ADJUSTMENT_CHANGE_TYPES = [
  "none",
  "amount_only",
  "gap_only",
  "amount_and_gap",
] as const;
export type CompositionAdjustmentChangeType = typeof COMPOSITION_ADJUSTMENT_CHANGE_TYPES[number];

export const COMPOSITION_CAPITAL_PAYMENT_STATUSES = [
  "verified_settled",
  "verified_unpaid_balance",
  "no_payment_record",
  "payment_evidence_incomplete",
  "not_applicable",
] as const;
export type CompositionCapitalPaymentStatus = typeof COMPOSITION_CAPITAL_PAYMENT_STATUSES[number];

export const COMPOSITION_EVENT_CATEGORIES = [
  "composition_registered",
  "composition_revised",
  "composition_closed",
  "member_lifecycle",
  "rent_recognized",
  "cash_movement",
  "maintenance_expense",
  "other_expense",
  "depreciation_impairment",
  "disposal",
  "period_close_adjustment",
  "payback_milestone",
] as const;
export type CompositionEventCategory = typeof COMPOSITION_EVENT_CATEGORIES[number];

export const COMPOSITION_EVENT_SCOPES = [
  "composition_structure",
  "composition_period",
  "member_lifecycle",
] as const;
export type CompositionEventScope = typeof COMPOSITION_EVENT_SCOPES[number];

export const COMPOSITION_EVENT_EVIDENCE_STATUSES = [
  "verified",
  "unassigned",
  "incomplete",
] as const;
export type CompositionEventEvidenceStatus = typeof COMPOSITION_EVENT_EVIDENCE_STATUSES[number];

export const COMPOSITION_EXPORT_SCOPES = ["full", "filtered"] as const;
export type CompositionExportScope = typeof COMPOSITION_EXPORT_SCOPES[number];

export const COMPOSITION_EXPORT_SECTIONS = [
  "overview",
  "roi",
  "fulfillment",
  "attributions",
  "events",
  "members",
  "drilldown",
] as const;
export type CompositionExportSection = typeof COMPOSITION_EXPORT_SECTIONS[number];

export const COMPOSITION_EVENT_MONTH_FIELDS = ["occurred", "recorded"] as const;
export type CompositionEventMonthField = typeof COMPOSITION_EVENT_MONTH_FIELDS[number];

export const COMPOSITION_ATTRIBUTION_VERDICTS = ["attributed", "unassigned", "outside"] as const;
export type CompositionAttributionVerdict = typeof COMPOSITION_ATTRIBUTION_VERDICTS[number];

export const COMPOSITION_CASH_TIMING_RELATIONS = [
  "during_membership",
  "pre_membership_prepayment",
  "between_memberships",
  "post_exit_collection",
] as const;
export type CompositionCashTimingRelation = typeof COMPOSITION_CASH_TIMING_RELATIONS[number];

export const COMPOSITION_FULFILLMENT_CLASSIFICATIONS = [
  "explicit_whole_kit_handover",
  "same_pickup_batch_co_held_sufficient_qty",
  "multi_pickup_co_held_sufficient_qty",
  "cumulative_all_members_never_co_held",
  "all_members_same_order_insufficient_qty",
  "all_members_same_order_unverified_as_kit",
  "partial_members_same_order",
  "solo_member_rental",
  "cash_or_adjustment_only_historical",
  "incomplete_evidence",
] as const;
export type CompositionFulfillmentClassification = typeof COMPOSITION_FULFILLMENT_CLASSIFICATIONS[number];

export const COMPOSITION_ORDER_MONTH_EVENT_TYPES = [
  "new_pickup",
  "carryover_active",
  "returned",
  "partial_return",
  "exchanged",
  "first_co_held",
  "cash_or_adjustment_only",
  "evidence_incomplete",
] as const;
export type CompositionOrderMonthEventType = typeof COMPOSITION_ORDER_MONTH_EVENT_TYPES[number];

export const COMPOSITION_WHOLE_KIT_PROOF_STATUSES = [
  "proven_zero_no_matching_orders",
  "composition_identity_not_recorded",
  "handover_evidence_incomplete",
  "handover_access_restricted",
  "handover_read_limit_exceeded",
  "future_window",
] as const;
export type CompositionWholeKitProofStatus = typeof COMPOSITION_WHOLE_KIT_PROOF_STATUSES[number];

export const COMPOSITION_MEMBER_HANDOVER_STATUSES = [
  "verified_sufficient",
  "verified_insufficient_qty",
  "unverified_missing",
  "conflict",
] as const;
export type CompositionMemberHandoverStatus = typeof COMPOSITION_MEMBER_HANDOVER_STATUSES[number];

export const COMPOSITION_ORDER_ATTRIBUTION_COVERAGES = [
  "all_lines_attributed",
  "partially_attributed",
  "unassigned",
  "outside",
] as const;
export type CompositionOrderAttributionCoverage = typeof COMPOSITION_ORDER_ATTRIBUTION_COVERAGES[number];

export const COMPOSITION_FULFILLMENT_COVERAGE_SCOPES = [
  "full_order_covered",
  "version_window_covered",
  "month_window_only",
  "handover_unavailable",
] as const;
export type CompositionFulfillmentCoverageScope = typeof COMPOSITION_FULFILLMENT_COVERAGE_SCOPES[number];

export const COMPOSITION_SPLIT_KIT_CATEGORIES = [
  "verified_solo_member_rental",
  "partial_members_same_order",
  "all_members_full_qty_co_held",
  "all_members_cumulative_never_co_held",
  "mixed_order_with_non_composition_items",
  "incomplete_or_unassigned",
] as const;
export type CompositionSplitKitCategory = typeof COMPOSITION_SPLIT_KIT_CATEGORIES[number];

export const COMPOSITION_HANDOVER_LOAD_STATUSES = [
  "loaded",
  "not_requested",
  "forbidden",
  "read_limit",
  "future_window",
] as const;
export type CompositionHandoverLoadStatusContract = typeof COMPOSITION_HANDOVER_LOAD_STATUSES[number];

export const COMPOSITION_HOLDING_EVIDENCE_STATUSES = [
  "verified",
  "partial",
  "missing",
] as const;
export type CompositionHoldingEvidenceStatus = typeof COMPOSITION_HOLDING_EVIDENCE_STATUSES[number];

export const COMPOSITION_FINANCIAL_COVERAGE_STATUSES = [
  "complete",
  "partial",
  "missing",
] as const;
export type CompositionFinancialCoverageStatus = typeof COMPOSITION_FINANCIAL_COVERAGE_STATUSES[number];

export const compositionAccountingQuery = z.object({
  revision: z.union([z.number(), z.string().regex(/^[1-9][0-9]{0,2}$/u).transform(Number)]).pipe(z.number().int().min(1).max(200)),
  month: periodMonth,
  basis: z.enum(ASSET_REPORT_BASES).default("current"),
}).strict();
export type CompositionAccountingQuery = z.input<typeof compositionAccountingQuery>;

export const compositionAccountingExportQuery = compositionAccountingQuery.extend({
  previewToken: previewTokenSchema,
  previewObservedAt: optionalIsoDateTime,
  exportScope: z.enum(COMPOSITION_EXPORT_SCOPES).default("full"),
  activeSection: z.enum(COMPOSITION_EXPORT_SECTIONS).optional(),
  memberGap: optionalFilterToken,
  eventScope: z.enum(COMPOSITION_EVENT_SCOPES).optional(),
  eventCategory: z.enum(COMPOSITION_EVENT_CATEGORIES).optional(),
  eventMember: optionalFilterToken,
  eventMonth: periodMonth.optional(),
  eventMonthField: z.enum(COMPOSITION_EVENT_MONTH_FIELDS).optional(),
  eventStatus: z.enum(COMPOSITION_EVENT_EVIDENCE_STATUSES).optional(),
  attrMember: optionalFilterToken,
  attrVerdict: z.enum(COMPOSITION_ATTRIBUTION_VERDICTS).optional(),
  attrMetric: z.enum(ASSET_PERIOD_METRICS).optional(),
  attrMonth: periodMonth.optional(),
  attrTiming: z.enum(COMPOSITION_CASH_TIMING_RELATIONS).optional(),
  fulClass: z.enum(COMPOSITION_FULFILLMENT_CLASSIFICATIONS).optional(),
}).strict();
export type CompositionAccountingExportQuery = z.input<typeof compositionAccountingExportQuery>;

export interface CompositionAccountingEntry extends AssetPeriodEntry {
  taxBasis: CompositionTaxBasis;
}

/** 将已归属日常费用、经营实付及租金核减做同源细分，不改变原 amounts 总额。 */
export interface CompositionExpenseBreakdown {
  maintenanceExpense: number | null;
  otherExpense: number | null;
  maintenanceExpensePaid: number | null;
  otherExpensePaid: number | null;
  /** 正式提前归还核减等负向租金调整，归属于 amounts.rent 之中，供拆解展示。 */
  rentReduction: number | null;
}

export interface CompositionAccountingGroup {
  currency: string;
  taxBasis: CompositionTaxBasis;
  amounts: AssetPeriodAmounts;
  expenseBreakdown: CompositionExpenseBreakdown;
}

/** 按原因、指标、币种与税口径去重汇总待归属原笔的笔数与有据金额（不计入组合已归属总额）。 */
export interface CompositionUnassignedGroup {
  reason: CompositionAccountingGap;
  metric: AssetPeriodMetric;
  currency: string | null;
  taxBasis: CompositionTaxBasis;
  count: number;
  amount: number | null;
}

/** 订单/成员级待核金额按指标、币种、税口径与原因严格分列，绝不把租金与实收等不同指标混加。 */
export interface CompositionUnassignedMetricBucket {
  metric: AssetPeriodMetric;
  currency: string | null;
  taxBasis: CompositionTaxBasis;
  reason: string;
  count: number;
  amount: number | null;
}

export interface CompositionMemberChange {
  kind: "asset" | "lot";
  id: string;
  label: string;
  unit: string;
  change: CompositionMemberChangeKind;
  previousQuantity: number | null;
  currentQuantity: number | null;
}

export interface CompositionMonthVersion {
  revision: number;
  label: string;
  action: "register" | "revise";
  effectiveFrom: string;
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
  recordedAt: string;
  /** 本版成员区间与查询营业月的半开交集；按登记月追溯旧成员补录时为 null。 */
  monthOverlap: { startAt: string; endAt: string } | null;
  memberCount: number;
  changes: CompositionMemberChange[];
}

/** 反映上次已关期或含调整版相对原期间服务期投影的金额变化与仅完整性（缺口）变化。 */
export interface CompositionGapAdjustment {
  changeType: CompositionAdjustmentChangeType;
  /** 当前身份在原成员期间是否具备实际办理调整的写权限（与只读可见性分离）。 */
  canAdjust: boolean;
  baselineKind: "closed" | "adjusted" | null;
  baselineVersion: number | null;
  baselineObservedAt: string | null;
  currentObservedAt: string;
  baselineGaps: string[];
  /** 始终为原期间服务期缺口（recorded 口径下绝不拿登记月缺口冒充服务期待调整）。 */
  currentServiceGaps: string[];
  addedGaps: string[];
  removedGaps: string[];
  pendingAmountEntries: number;
}

export interface CompositionAccountingMember {
  /** 来源取当时冻结的单件或批次。quantity 是当版实际入组量，source.quantity 是原来源可用量。 */
  source: CompositionMemberSource;
  quantity: number;
  /** 单件经营档案尚未明确币种时省略，成员原件仍可追溯。 */
  currency?: string;
  periodVersion: number | null;
  observedAt: string | null;
  /** 原来源在所选历史期末之后是否发生过修订或补录（沿 operatingBasis.changedAfter 同批多截止核定）。 */
  changedAfterCutoff: boolean;
  closedSnapshotObservedAt: string | null;
  adjustedSnapshotObservedAt: string | null;
  gapAdjustment: CompositionGapAdjustment;
  /** 本版成员与查询月的半开交集。登记月口径仍按每笔原发生时间或服务期核归属。 */
  interval: { startAt: string; endAt: string } | null;
  /** 成员实际退出时间（单件/批次退出，与组合关闭和批次拆并分别展示）。 */
  memberExitedAt: string | null;
  /** 经营批次拆并终止时间（仅批次适用）。 */
  lotRestructuredAt: string | null;
  /** 仅汇总本成员在当版已归属的 entries（按税口径分列），用于横向诊断成员盈亏与养护成本。 */
  groups: CompositionAccountingGroup[];
  entries: CompositionAccountingEntry[];
  unassigned: { entry: CompositionAccountingEntry; reason: CompositionAccountingGap }[];
  /** 含原资产期间上报的缺口。无金额依据的缺项只显示原因。 */
  gaps: string[];
}

export interface CompositionMetricCoverage {
  knownCount: number;
  totalCount: number;
}

export const COMPOSITION_WINDOW_COVERAGE_KEYS = [
  "rent",
  "maintenanceExpense",
  "otherExpense",
  "contribution",
  "afterDepreciation",
  "netOperatingCash",
] as const;
export type CompositionWindowCoverageKey = typeof COMPOSITION_WINDOW_COVERAGE_KEYS[number];

/** 严格限定在固定组合有效成员区间内的累计经营与资金归属（含成员离组或关闭后才实际收付的原组合期间有据资金）。 */
export interface CompositionWindowSummary {
  rent: number | null;
  rentReduction: number | null;
  maintenanceExpense: number | null;
  otherExpense: number | null;
  contribution: number | null;
  depreciation: number | null;
  impairment: number | null;
  afterDepreciation: number | null;
  received: number | null;
  refunded: number | null;
  voided: number | null;
  maintenancePaid: number | null;
  otherExpensePaid: number | null;
  netOperatingCash: number | null;
  /** 组合期间内实际退出交接对应的真实处置净回款（不含处置应收）。 */
  disposalNetReceived: number | null;
  /** 原业务发生在组合有效期内、实际资金在成员离组或组合关闭后才发生的已关联资金笔数。 */
  postExitCashIncludedCount: number;
  /** 原业务发生在组合有效期内、实际资金在成员入组前预收/预付的已关联资金笔数。 */
  preMembershipCashIncludedCount: number;
  /** 成员离组后再次入组期间发生的已关联资金笔数。 */
  betweenMembershipsCashIncludedCount: number;
  /** 因跨组合边界、部分批次或无法证明归属组合有效期的待核原笔数。 */
  unassignedCount: number;
  /** 明确属于组合成立前、离组后或组合关闭后独立经营的原笔数（不计入组合回本）。 */
  outsideIndependentCount: number;
}

export const COMPOSITION_INVESTMENT_COVERAGE_KEYS = [
  "capitalConfirmed",
  "capitalPaid",
  "capitalOutstanding",
  "lifetimeRent",
  "lifetimeMaintenanceExpense",
  "lifetimeContribution",
  "lifetimeAfterDepreciation",
  "lifetimeNetOperatingCash",
  "disposalSaleAmount",
  "disposalNetReceived",
  "bookValueRemaining",
  "bookValueDisposed",
] as const;
export type CompositionInvestmentCoverageKey = typeof COMPOSITION_INVESTMENT_COVERAGE_KEYS[number];

/** 同一币种内按实际税口径拆分的经营贡献与覆盖度，禁止在无换算依据时将混合税口径合并为完整利润。 */
export interface CompositionInvestmentTaxBasisRow {
  taxBasis: CompositionTaxBasis;
  includedMemberCount: number;
  capitalConfirmed: number | null;
  lifetimeRent: number | null;
  lifetimeExpense: number | null;
  lifetimeContribution: number | null;
  compositionWindowRent: number | null;
  compositionWindowExpense: number | null;
  compositionWindowContribution: number | null;
  coverage: {
    capitalConfirmed: CompositionMetricCoverage;
    lifetimeRent: CompositionMetricCoverage;
    lifetimeExpense: CompositionMetricCoverage;
    compositionWindowRent: CompositionMetricCoverage;
    compositionWindowExpense: CompositionMetricCoverage;
  };
}

/** 成员历史上已换出但曾在组合有效期内归属的经营汇总，确保跨版本累计时不凭空消失。 */
export interface CompositionExitedMemberSummary {
  kind: "asset" | "lot";
  id: string;
  label: string;
  unit: string;
  currency: string | null;
  activeRevisions: number[];
  firstJoinedAt: string;
  lastExitedAt: string | null;
  compositionWindow: CompositionWindowSummary;
  missingEvidence: string[];
}

/** 跨版本成员换入换出前后的并列观察（仅展示各版原事实，严禁推断换件新增利润）。 */
export interface CompositionVersionTransitionSummary {
  revision: number;
  label: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
  memberCount: number;
  changes: CompositionMemberChange[];
  currencies: Array<{
    currency: string;
    taxBasis: CompositionTaxBasis;
    rent: number | null;
    maintenanceExpense: number | null;
    otherExpense: number | null;
    contribution: number | null;
    netOperatingCash: number | null;
  }>;
  unassignedCount: number;
  gaps: string[];
}

/** 单成员截至所选期末的完整生命周期投入、净值、处置与现金回本事实，以及严格分离的组合有效期间经营汇总。 */
export interface CompositionMemberInvestment {
  kind: "asset" | "lot";
  id: string;
  label: string;
  unit: string;
  quantity: number;
  sourceQuantity: number;
  fullMemberIncluded: boolean;
  hadHistoricalPartialQuantity: boolean;
  currency: string | null;
  taxBases: CompositionTaxBasis[];
  changedAfterCutoff: boolean;
  memberExitedAt: string | null;
  lotRestructuredAt: string | null;
  hasPreCompositionCapital: boolean;
  hasPreCompositionRent: boolean;
  hasPreCompositionCash: boolean;
  hasPostExitIndependentCash: boolean;
  capitalConfirmed: number | null;
  capitalPaid: number | null;
  capitalOutstanding: number | null;
  capitalPaymentStatus: CompositionCapitalPaymentStatus;
  lifetimeRent: number | null;
  lifetimeRentReduction: number | null;
  lifetimeReceived: number | null;
  lifetimeRefunded: number | null;
  lifetimeVoided: number | null;
  lifetimeMaintenanceExpense: number | null;
  lifetimeOtherExpense: number | null;
  lifetimeMaintenancePaid: number | null;
  lifetimeOtherExpensePaid: number | null;
  lifetimeDepreciation: number | null;
  lifetimeImpairment: number | null;
  lifetimeContribution: number | null;
  lifetimeAfterDepreciation: number | null;
  lifetimeNetOperatingCash: number | null;
  disposalSaleAmount: number | null;
  disposalNetReceived: number | null;
  disposalRefunded: number | null;
  disposalOutstanding: number | null;
  bookValueRemaining: number | null;
  bookValueDisposed: number | null;
  compositionWindow: CompositionWindowSummary;
  payback: AssetPayback | null;
  paybackAtFirstCovered: { date: string; investment: number; netReturned: number } | null;
  missingEvidence: string[];
}

/** 按原币种汇总的全量入组成员生命周期投入与现金覆盖（严格排除部分批次与币种不明成员，显式分列税口径与各项覆盖度）。 */
export interface CompositionInvestmentGroup {
  currency: string;
  taxBases: CompositionTaxBasis[];
  hasMixedTaxBasis: boolean;
  totalVersionMemberCount: number;
  includedMemberCount: number;
  excludedMemberIds: string[];
  metricCoverage: Record<CompositionInvestmentCoverageKey, CompositionMetricCoverage>;
  windowCoverage: Record<CompositionWindowCoverageKey, CompositionMetricCoverage>;
  taxBasisBreakdown: CompositionInvestmentTaxBasisRow[];
  capitalConfirmed: number | null;
  capitalPaid: number | null;
  capitalOutstanding: number | null;
  lifetimeRent: number | null;
  lifetimeRentReduction: number | null;
  lifetimeReceived: number | null;
  lifetimeRefunded: number | null;
  lifetimeVoided: number | null;
  lifetimeMaintenanceExpense: number | null;
  lifetimeOtherExpense: number | null;
  lifetimeMaintenancePaid: number | null;
  lifetimeOtherExpensePaid: number | null;
  lifetimeDepreciation: number | null;
  lifetimeImpairment: number | null;
  lifetimeContribution: number | null;
  lifetimeAfterDepreciation: number | null;
  lifetimeNetOperatingCash: number | null;
  disposalSaleAmount: number | null;
  disposalNetReceived: number | null;
  disposalRefunded: number | null;
  disposalOutstanding: number | null;
  bookValueRemaining: number | null;
  bookValueDisposed: number | null;
  compositionWindowTotals: CompositionWindowSummary;
  wholeCompositionPayback: AssetPayback | null;
  wholePaybackAtFirstCovered: { date: string; investment: number; netReturned: number } | null;
  wholePaybackRestrictionReasons: string[];
}

export interface CompositionInvestmentSummary {
  asOf: string;
  compositionEstablishedAt: string;
  snapshotMode: "current_recomputed_as_of";
  independentFromClosedSnapshot: boolean;
  hasMemberStructureChanges: boolean;
  hasMemberRevisions: boolean;
  hasPostPeriodSourceChanges: boolean;
  members: CompositionMemberInvestment[];
  exitedMembers: CompositionExitedMemberSummary[];
  versionTransitions: CompositionVersionTransitionSummary[];
  groups: CompositionInvestmentGroup[];
  missingEvidence: string[];
}

/** 固定组合逐笔经营与资金归属核对行：说明原凭证份额如何拆分为组合已归属、可证明待归属与其他/独立经营，绝不补差造平。 */
export interface CompositionAttributionRow {
  id: string;
  sourceType: AssetPeriodEntry["source"];
  sourceId: string;
  sourceRevision: string;
  key: string;
  metric: AssetPeriodMetric;
  currency: string | null;
  taxBasis: CompositionTaxBasis;
  orderId: string | null;
  orderLineKey: string | null;
  cashEventId: string | null;
  allocationId: string | null;
  reversalId: string | null;
  serviceStartAt: string | null;
  serviceEndAt: string | null;
  occurredAt: string;
  recordedAt: string;
  month: string;
  recordedMonth: string;
  memberKind: "asset" | "lot";
  memberId: string;
  memberLabel: string;
  compositionRevision: number | null;
  coveredRevisions: number[];
  memberPeriodVersion: number | null;
  originalAmount: number;
  attributedAmount: number | null;
  unassignedAmount: number | null;
  outsideAmount: number | null;
  verdict: CompositionAttributionVerdict;
  cashTimingRelation: CompositionCashTimingRelation | null;
  reason: string | null;
  orderHasOtherTargets: boolean;
}

/** 按原凭证税口径拆分的单订单-单成员当月经营与资金明细，防止不同税口径原笔（如养护单与订单租金）串组。 */
export interface CompositionOrderMemberTaxBasisBreakdown {
  taxBasis: CompositionTaxBasis;
  confirmedRent: number | null;
  attributedRent: number | null;
  unassignedRent: number | null;
  receivedCash: number | null;
  refundedCash: number | null;
  voidedCash: number | null;
  netCash: number | null;
  cashTimingUnknown: boolean;
  unassignedByMetric: CompositionUnassignedMetricBucket[];
}

export interface CompositionFulfillmentOrderMember {
  kind: "asset" | "lot";
  id: string;
  label: string;
  itemGroupId: string;
  requiredQuantity: number;
  /** 截至观察截止时点的累计实际领取数量（按原 sourceAllocationId 去重，分批归还拆分不重复计数）；缺少交接凭据时为 null。 */
  deliveredQuantity: number | null;
  /** 兼容字段：等同 versionPeakConcurrentHeldQuantity（严格限定于当前组合版本有效窗与截止时点内）。 */
  peakConcurrentHeldQuantity: number | null;
  /** 当前组合版本有效期内截至观察截止的同时持有峰值数量（绝不混入版本外峰值）。 */
  versionPeakConcurrentHeldQuantity: number | null;
  /** 当前查询营业月内截至观察截止的同时持有峰值数量。 */
  monthPeakConcurrentHeldQuantity: number | null;
  /** 截至观察截止时点的累计已归还数量（历史月严禁提前计入未来月归还）。 */
  returnedQuantity: number | null;
  /** 截至观察截止时点仍在租数量（历史月按截止时点还原在租余量）。 */
  openQuantity: number | null;
  /** 月初延续在租数量（早于月初领取且月初尚未归还）。 */
  openingCarryoverQuantity: number | null;
  /** 本月新增领取数量（发生于 [monthStart, cutoff)）。 */
  newPickedUpQuantityInMonth: number | null;
  /** 本月新增归还数量（归还发生于 [monthStart, cutoff)）。 */
  newReturnedQuantityInMonth: number | null;
  /** 截至观察截止时点累计已归还数量（与 returnedQuantity 同源）。 */
  cumulativeReturnedQuantityAsOfCutoff: number | null;
  /** 截至观察截止时点仍在租数量（与 openQuantity 同源）。 */
  endingOpenQuantityAsOfCutoff: number | null;
  /** 批次截至观察截止时点的原在册余量（取自 DEV-2 registered；单件或缺少覆盖时为 null）。 */
  lotRegisteredQuantityAsOfCutoff: number | null;
  /** 批次仅部分数量入组导致财务份额待归属（与可证明实物交接数量分离表达，不因此抹除实物数量事实）。 */
  partialLotFinancialUnassigned: boolean;
  pickupBatchIds: string[];
  uniquePickupCount: number;
  newPickupCountInMonth: number;
  exchangeInCount: number;
  exchangeOutCount: number;
  exchangeInInMonthCount: number;
  exchangeOutInMonthCount: number;
  handoverStatus: CompositionMemberHandoverStatus;
  /** 仅归属本订单及本区间交接的交接/容量缺口，防止同成员其他订单的缺口误伤本单。 */
  scopedGaps: string[];
  /** 批次在册余量是否低于组合要求数量（例如 10 块退 4 块剩 6 块时无法满足要求 10 块的组合）。 */
  registeredBelowRequirement: boolean;
  hasCapacityConflict: boolean;
  memberOriginalRent: number | null;
  currentMonthRent: number | null;
  currentMonthRentReduction: number | null;
  currentMonthAttributedRent: number | null;
  currentMonthUnassignedRent: number | null;
  currentMonthReceived: number | null;
  currentMonthRefunded: number | null;
  currentMonthVoided: number | null;
  /** 仅当实收、实退、冲回均有完整时间依据时返回净实收，否则为 null。 */
  currentMonthNetCash: number | null;
  windowAttributedRent: number | null;
  windowAttributedReceived: number | null;
  windowAttributedRefunded: number | null;
  windowAttributedVoided: number | null;
  /** 按指标、币种、税口径与原因分列的待归属金额，严禁把租金与实收等不同指标混加。 */
  windowUnassignedByMetric: CompositionUnassignedMetricBucket[];
  /** 严格按原凭证税口径分列的当月租金与资金明细，避免单成员单一税口径串组。 */
  financialsByTaxBasis: CompositionOrderMemberTaxBasisBreakdown[];
  confirmedRent: number | null;
  rentReduction: number | null;
  receivedCash: number | null;
  refundedCash: number | null;
  voidedCash: number | null;
  attributionCoverage: CompositionOrderAttributionCoverage;
  attributedToComposition: boolean;
}

export interface CompositionFulfillmentOrder {
  orderId: string;
  /** 缺少币种依据时严格保留 null，严禁默认回退 CNY。 */
  currency: string | null;
  classification: CompositionFulfillmentClassification;
  /** 明确标注本订单实物交接的覆盖范围（全单覆盖 / 当前版本覆盖 / 仅当月窗口 / 交接不可用），避免拿当月交接推断历史从未共持。 */
  coverageScope: CompositionFulfillmentCoverageScope;
  coverageWindow: { startAt: string; endAt: string } | null;
  observationCutoffAt: string;
  /** 本月内该订单真实发生的事件类型（严格区分本月新领、上期在租延续、归还、换货与仅资金变化的历史单）。 */
  monthEventTypes: CompositionOrderMonthEventType[];
  orderOriginalRent: number | null;
  feeStartAt: string | null;
  feeEndAt: string | null;
  pickupStartAt: string | null;
  /** 截至观察截止时点已发生的最后归还时间（历史月严禁泄露未来归还时间）。 */
  returnEndAt: string | null;
  /** 业务领取批号去重数（pickup.batchId 去重）。 */
  pickupBatchCount: number;
  /** 原分配来源去重数（pickup.sourceAllocationId 去重，与业务领取批号分别展示）。 */
  uniquePickupCount: number;
  uniquePickupAllocationCount: number;
  newPickupCountInMonth: number;
  newPickupBatchCountInMonth: number;
  newPickupAllocationCountInMonth: number;
  /** 本单在查询月期初延续、本月新领、本月新还与期末仍在租的件数合计（仅在全部活跃成员具备交接数量时返回）。 */
  openingCarryoverQuantity: number | null;
  newPickedUpQuantityInMonth: number | null;
  newReturnedQuantityInMonth: number | null;
  endingOpenQuantityAsOfCutoff: number | null;
  /** 本单在当前组合版本有效期内（截至观察截止）全部必要成员同时足量共同持有的真实时长（ms，仅计持续时长 > 0 的半开区间）。 */
  coHeldFullQtyMillis: string;
  /** 显式同源字段：当前组合版本有效期内截至观察截止的足量共同持有时长（ms）。 */
  coHeldFullQtyMillisInVersion: string;
  /** 截断到当前查询营业月的足量共同持有时长（ms，供跨月不重复累加）。 */
  coHeldFullQtyMillisInMonth: string;
  /** 完整观察窗口内的足量共同持有时长（ms，受 coverageScope 约束）。 */
  coHeldFullQtyMillisObserved: string;
  /** 订单级持有时长证据状态：明确区分真实零（verified 且 "0"）、部分覆盖（partial）与缺交接凭据（missing）。 */
  holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
  /** 任一成员持有量 > 0 的半开区间并集（裁剪到当月与当版有效期及截止，排除全还再领空档，多成员重叠不重复计订单时长；缺证时为 null）。 */
  anyMemberHeldMillisInMonth: string | null;
  /** 任一成员持有量 > 0 的半开区间并集（裁剪到当前组合版本有效期与截止；缺证时为 null）。 */
  anyMemberHeldMillisInVersion: string | null;
  /** 任一成员持有量 > 0 的完整观察窗半开区间并集（截至观察截止；缺证时为 null）。 */
  anyMemberHeldMillisObserved: string | null;
  /** 成员件时（Σ 持有数量 × 区间时长，单位：件·毫秒，裁剪到当月与当版有效期及截止；区别于订单并集时长；缺证时为 null）。 */
  memberQuantityHeldMillisInMonth: string | null;
  /** 成员件时（裁剪到当前组合版本有效期与截止；缺证时为 null）。 */
  memberQuantityHeldMillisInVersion: string | null;
  /** 兼容字段：等同 versionFirstCoHeldAt（当前版本内首次形成足量共同持有起时）。 */
  firstCoHeldAt: string | null;
  /** 仅当全单交接历史完整覆盖时返回的订单级首次足量共同持有起时；历史仅覆盖单月时为 null。 */
  orderFirstCoHeldAt: string | null;
  /** 当前组合版本有效期内首次形成足量共同持有的真实起时；此前版本已形成则另见 orderFirstCoHeldAt。 */
  versionFirstCoHeldAt: string | null;
  /** 当前查询营业月内首次观察到足量共同持有的起时（若上月已形成共持，本月延续不计入首次形成）。 */
  monthFirstObservedCoHeldAt: string | null;
  hasPartialReturn: boolean;
  hasStaggeredReturn: boolean;
  hasExchange: boolean;
  crossesVersionBoundary: boolean;
  closedAfterPickup: boolean;
  hasReduction: boolean;
  hasAdjustments: boolean;
  hasNonCompositionLines: boolean;
  issues: string[];
  handoverGaps: string[];
  requiredMembersCount: number;
  presentMembersCount: number;
  sufficientHandoverMembersCount: number;
  missingMemberLabels: string[];
  insufficientQtyMemberLabels: string[];
  members: CompositionFulfillmentOrderMember[];
  evidenceNotes: string[];
}

/** 拆套独租与共同出租六类经营贡献分析（父组合与成员绝不双计，跨切标签显式标注不可累加）。 */
export interface CompositionSplitKitContributionCurrency {
  currency: string | null;
  taxBasis: CompositionTaxBasis;
  memberShareCount: number;
  rentKnownCount: number;
  cashKnownCount: number;
  missingCashCount: number;
  financialCoverageStatus: CompositionFinancialCoverageStatus;
  confirmedRent: number | null;
  attributedRent: number | null;
  receivedCash: number | null;
  refundedCash: number | null;
  voidedCash: number | null;
  /** 仅当本币种税口径下全部成员份额均具备完整资金时序依据时返回完整净实收；部分缺证时严格为 null，不冒充完整净额。 */
  netCash: number | null;
  /** 仅在部分成员具备资金依据时的已核子集净实收（与完整 netCash 严格分列）。 */
  verifiedPartialNetCash: number | null;
  unassignedByMetric: CompositionUnassignedMetricBucket[];
}

export interface CompositionSplitKitContributionGroup {
  category: CompositionSplitKitCategory;
  /** 标记是否为跨维度观察组（如“同单含非本组合设备”与其他主分类有交集，汇总时严禁直接跨组相加）。 */
  isCrossCutDimension: boolean;
  orderCount: number;
  holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
  verifiedHoldingOrderCount: number;
  partialHoldingOrderCount: number;
  missingHoldingOrderCount: number;
  observedCoHeldMillis: string;
  /** 兼容字段：按已核订单任一成员持有并集时长合计（排除全还再领空档；全缺证时为 "0"，请结合 holdingEvidenceStatus 与 observedAnyMemberHeldMillis 核对）。 */
  observedHoldingMillis: string;
  /** 已核订单的任一成员持有并集时长合计（裁剪至当月与当版有效期；全部订单缺证时为 null，绝不把缺证当真实零）。 */
  observedAnyMemberHeldMillis: string | null;
  /** 已核订单的成员件时合计（件·毫秒，区别于订单并集时长；全部订单缺证时为 null）。 */
  observedMemberQuantityHeldMillis: string | null;
  orderIds: string[];
  currencies: CompositionSplitKitContributionCurrency[];
  attributionNote: string;
}

export interface CompositionFulfillmentMemberSummary {
  kind: "asset" | "lot";
  id: string;
  label: string;
  itemGroupId: string;
  requiredQuantity: number;
  samePickupBatchCoHeldCount: number;
  multiPickupCoHeldCount: number;
  cumulativeNeverCoHeldCount: number;
  sameOrderAllMembersCount: number;
  sameOrderPartialMembersCount: number;
  soloRentalCount: number;
  verifiedPhysicalSoloCount: number;
  /** 当月分期确认的独租总租金 vs 严格已归属组合的独租租金 vs 待归属独租租金。 */
  soloConfirmedRent: number | null;
  soloAttributedRent: number | null;
  soloUnassignedRent: number | null;
  /** 当月同单多成员确认租金 vs 严格已归属组合租金 vs 待归属租金（注：非明确整套交易收入）。 */
  sharedConfirmedRent: number | null;
  sharedAttributedRent: number | null;
  sharedUnassignedRent: number | null;
  windowAttributedRent: number | null;
  handoverCoverage: "complete" | "partial" | "missing";
  currency: string | null;
  gaps: string[];
}

/** 基于原订单分期、真实资金、DEV-2 原始出租交接与半开区间扫描的固定组合履约与独租分析。 */
export interface CompositionFulfillmentSummary {
  verifiedWholeKitCount: number | null;
  wholeKitProofStatus: CompositionWholeKitProofStatus;
  wholeKitProofLimitation: string;
  /** 本次履约读取的实际历史交接覆盖范围与窗口边界。 */
  coverageScope: CompositionFulfillmentCoverageScope;
  handoverWindow: { startAt: string; endAt: string; asOf: string } | null;
  observationCutoffAt: string;
  /** 本期含实际出租或交接活动的去重原订单数（不含仅资金/退款/核减变化的历史订单）。 */
  distinctRentalOrderCount: number;
  /** 本期仅有收款、退款、冲回、租金核减或补登费用，而无出租持有活动的历史订单数（不计入出租次数）。 */
  cashOnlyHistoricalOrderCount: number;
  newPickupOrderCount: number;
  /** 兼容字段：等同 newPickupAllocationCount。 */
  newUniquePickupCount: number;
  /** 本月新增去重业务领取批号数（pickup.batchId 去重）。 */
  newPickupBatchCount: number;
  /** 本月新增去重原分配领取来源数（pickup.sourceAllocationId 去重）。 */
  newPickupAllocationCount: number;
  carryoverActiveOrderCount: number;
  returnedOrderCount: number;
  partialReturnOrderCount: number;
  exchangedOrderCount: number;
  firstCoHeldInMonthOrderCount: number;
  openingCarryoverQuantity: number | null;
  newPickedUpQuantityInMonth: number | null;
  newReturnedQuantityInMonth: number | null;
  endingOpenQuantityAsOfCutoff: number | null;
  /** 同批领取且形成持续时长 > 0 足量共同持有的订单数（仍区别于明确组合身份交付）。 */
  samePickupBatchCoHeldCount: number;
  /** 多次领取后形成持续时长 > 0 足量共同持有的订单数。 */
  multiPickupCoHeldCount: number;
  /** 累计领取覆盖全员、但从未形成足量共同持有（如先借后还再借其他件）的订单数。 */
  cumulativeAllMembersNeverCoHeldCount: number;
  allMembersInsufficientQtyCount: number;
  sameOrderAllMembersCount: number;
  sameOrderPartialMembersCount: number;
  soloMemberRentalCount: number;
  incompleteEvidenceOrderCount: number;
  /** 本查询月内全部订单足量共同持有区间的实际交集时长总计（ms）。 */
  coHeldDurationMillisInMonth: string;
  handoverEvidenceLoaded: boolean;
  handoverGapCount: number;
  crossMonthDedupeNote: string;
  splitKitContribution: CompositionSplitKitContributionGroup[];
  orders: CompositionFulfillmentOrder[];
  memberBreakdown: CompositionFulfillmentMemberSummary[];
}

/** 从原组合履历、成员期间、订单、工单、付款与处置投影出的只读历史经营事件，绝不将当前分析观察伪装成历史事件。 */
export interface CompositionOperatingEvent {
  id: string;
  category: CompositionEventCategory;
  scope: CompositionEventScope;
  occurredAt: string | null;
  occurredDate: string;
  recordedAt: string | null;
  month: string;
  recordedMonth: string | null;
  revision: number | null;
  memberKind: "asset" | "lot" | null;
  memberId: string | null;
  memberLabel: string | null;
  amount: number | null;
  currency: string | null;
  taxBasis: CompositionTaxBasis | null;
  sourceType: "composition" | AssetPeriodEntry["source"] | "period_event" | "profile";
  sourceId: string;
  sourceRevision: string | null;
  evidenceStatus: CompositionEventEvidenceStatus;
  evidenceGaps: string[];
  detailCode: string;
  memberChanges?: CompositionMemberChange[];
}

export interface CompositionAccountingView {
  id: string;
  revision: number;
  headRevision: number;
  label: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
  closedAt: string | null;
  recordedAt: string;
  month: string;
  basis: typeof ASSET_REPORT_BASES[number];
  snapshotMode: CompositionSnapshotMode;
  startAt: string;
  endAt: string;
  timeZone: string;
  observedAt: string;
  previewToken: string;
  canExport: boolean;
  memberChanges: CompositionMemberChange[];
  versionsInMonth: CompositionMonthVersion[];
  members: CompositionAccountingMember[];
  groups: CompositionAccountingGroup[];
  unassignedSummary: CompositionUnassignedGroup[];
  investment: CompositionInvestmentSummary;
  attributions: CompositionAttributionRow[];
  fulfillment: CompositionFulfillmentSummary;
  events: CompositionOperatingEvent[];
  eventsRangeNote: string;
  gaps: string[];
}

export interface CompositionAccountingExportFilters {
  activeSection?: CompositionExportSection;
  memberGap?: string;
  eventScope?: CompositionEventScope;
  eventCategory?: CompositionEventCategory;
  eventMember?: string;
  eventMonth?: string;
  eventMonthField?: CompositionEventMonthField;
  eventStatus?: CompositionEventEvidenceStatus;
  attrMember?: string;
  attrVerdict?: CompositionAttributionVerdict;
  attrMetric?: AssetPeriodMetric;
  attrMonth?: string;
  attrTiming?: CompositionCashTimingRelation;
  fulClass?: CompositionFulfillmentClassification;
}

export interface CompositionFilteredAttributionSummary {
  totalCount: number;
  attributedCount: number;
  unassignedCount: number;
  outsideCount: number;
}

export interface CompositionExportFullScopeReference {
  totalMembers: number;
  totalOrders: number;
  distinctRentalOrderCount: number;
  wholeKitProofStatus: CompositionWholeKitProofStatus;
  verifiedWholeKitCount: number | null;
  handoverGapCount: number;
  totalAttributions: number;
  totalEvents: number;
}

export interface CompositionAccountingExport {
  exportKind: "composition_accounting";
  exportScope: CompositionExportScope;
  appliedFilters: CompositionAccountingExportFilters;
  previewObservedAt: string;
  verifiedAt: string;
  exportedAt: string;
  aggregationRule: "do_not_double_count_composition_and_members";
  traceOnlySections: readonly string[];
  filteredSummaryGroups: CompositionAccountingGroup[] | null;
  filteredAttributionSummary: CompositionFilteredAttributionSummary | null;
  /** 筛选导出时单独标明全组合参考边界，绝不与当前筛选合计混淆。 */
  fullScopeReference: CompositionExportFullScopeReference | null;
  view: CompositionAccountingView;
}

export const COMPOSITION_TREND_MAX_MONTHS = 24;
export const COMPOSITION_TREND_CLOSED_STATUSES = ["all_closed", "partial_closed", "open", "adjusted"] as const;
export type CompositionTrendClosedStatus = typeof COMPOSITION_TREND_CLOSED_STATUSES[number];
export const COMPOSITION_TREND_ACTIVITY_STATUSES = [
  "active",
  "no_activity",
  "not_started",
  "closed_composition",
  "missing_history",
] as const;
export type CompositionTrendActivityStatus = typeof COMPOSITION_TREND_ACTIVITY_STATUSES[number];
export const COMPOSITION_TREND_ANOMALIES = [
  "version_switched",
  "recorded_prior_version",
  "negative_contribution",
  "negative_after_depreciation",
  "negative_net_cash",
  "maintenance_expense_present",
  "unassigned_entries",
  "open_period",
  "adjustment_pending",
  "gap_adjustment_pending",
  "data_gaps",
] as const;
export type CompositionTrendAnomaly = typeof COMPOSITION_TREND_ANOMALIES[number];

function trendMonthDistance(fromMonth: string, throughMonth: string) {
  const fy = Number(fromMonth.slice(0, 4)), fm = Number(fromMonth.slice(5));
  const ty = Number(throughMonth.slice(0, 4)), tm = Number(throughMonth.slice(5));
  return (ty - fy) * 12 + (tm - fm) + 1;
}

function validateTrendRange(value: { fromMonth: string; throughMonth: string }, ctx: z.RefinementCtx) {
  if (value.throughMonth < value.fromMonth) {
    ctx.addIssue({ code: "custom", path: ["throughMonth"], message: "截止月份不能早于起始月份" });
    return;
  }
  if (trendMonthDistance(value.fromMonth, value.throughMonth) > COMPOSITION_TREND_MAX_MONTHS) {
    ctx.addIssue({ code: "custom", path: ["throughMonth"], message: "跨期趋势一次最多查询 24 个连续营业月" });
  }
}

const trendQueryBase = z.object({
  fromMonth: periodMonth,
  throughMonth: periodMonth,
  basis: z.enum(ASSET_REPORT_BASES).default("current"),
}).strict();

export const compositionAccountingTrendQuery = trendQueryBase.superRefine(validateTrendRange);
export type CompositionAccountingTrendQuery = z.input<typeof compositionAccountingTrendQuery>;

export const compositionAccountingTrendExportQuery = trendQueryBase.extend({
  previewToken: previewTokenSchema,
  previewObservedAt: optionalIsoDateTime,
  exportScope: z.enum(COMPOSITION_EXPORT_SCOPES).default("full"),
  anomaly: z.enum(COMPOSITION_TREND_ANOMALIES).optional(),
}).strict().superRefine(validateTrendRange);
export type CompositionAccountingTrendExportQuery = z.input<typeof compositionAccountingTrendExportQuery>;

export interface CompositionTrendVersionSlice {
  revision: number;
  label: string;
  action: "register" | "revise";
  effectiveFrom: string;
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
  recordedAt: string;
  monthOverlap: { startAt: string; endAt: string } | null;
  retrospectiveRecorded: boolean;
  memberCount: number;
  memberKeys: Array<{
    kind: "asset" | "lot";
    id: string;
    label: string;
    quantity: number;
    unit: string;
    locationId: string;
    itemGroupId: string;
  }>;
  changes: CompositionMemberChange[];
  groups: CompositionAccountingGroup[];
  unassignedCount: number;
  unassignedSummary: CompositionUnassignedGroup[];
  closedStatus: CompositionTrendClosedStatus;
  amountOnlyAdjustmentCount: number;
  gapOnlyAdjustmentCount: number;
  amountAndGapAdjustmentCount: number;
  gapAdjustmentCount: number;
  gaps: string[];
}

/** 单月跨期趋势中的真实履约统计（严格按当月截止时点裁剪，与财务金额分开降级）。 */
export interface CompositionTrendFulfillmentMonth {
  handoverStatus: CompositionHandoverLoadStatusContract;
  coverageScope: CompositionFulfillmentCoverageScope;
  distinctRentalOrderCount: number;
  newPickupOrderCount: number;
  newPickupBatchCount: number;
  newPickupAllocationCount: number;
  carryoverActiveOrderCount: number;
  openingCarryoverQuantity: number | null;
  newPickedUpQuantity: number | null;
  fullReturnOrderCount: number;
  partialReturnOrderCount: number;
  newReturnedQuantity: number | null;
  exchangedOrderCount: number;
  endingOpenOrderCount: number;
  endingOpenQuantity: number | null;
  firstCoHeldInMonthOrderCount: number;
  coHeldOrderCount: number;
  coHeldDurationMillis: string;
  /** 当月任一组合相关成员持有量 > 0 的订单并集时长合计（ms，排除全还再领空档与同单多成员重叠重复计次）。 */
  anyMemberHeldDurationMillis: string;
  /** 当月成员件时合计（件·毫秒，区别于订单时长与足量共持时长）。 */
  memberQuantityHeldDurationMillis: string;
  holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
  samePickupBatchCoHeldCount: number;
  multiPickupCoHeldCount: number;
  cumulativeNeverCoHeldCount: number;
  soloMemberRentalCount: number;
  partialMembersSameOrderCount: number;
  insufficientQtyOrderCount: number;
  incompleteEvidenceOrderCount: number;
  cashOnlyHistoricalOrderCount: number;
  handoverGapCount: number;
  gaps: string[];
}

export interface CompositionTrendVersionFulfillmentContribution {
  revision: number;
  label: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  distinctRentalOrderCount: number;
  coHeldOrderCount: number;
  coHeldDurationMillis: string;
  anyMemberHeldDurationMillis: string;
  memberQuantityHeldDurationMillis: string;
  soloRentalOrderCount: number;
  partialMembersOrderCount: number;
  incompleteEvidenceOrderCount: number;
}

/** 整个趋势查询区间内跨月去重后的履约汇总（严禁直接将各月订单数或领取数相加）。 */
export interface CompositionTrendFulfillmentSummary {
  handoverStatus: CompositionHandoverLoadStatusContract;
  coverageScope: CompositionFulfillmentCoverageScope;
  handoverWindow: { startAt: string; endAt: string; asOf: string } | null;
  periodDistinctRentalOrderCount: number;
  periodNewPickupOrderCount: number;
  periodUniquePickupBatchCount: number;
  periodUniquePickupAllocationCount: number;
  openingCarryoverOrderCount: number;
  openingCarryoverQuantity: number | null;
  periodFullReturnOrderCount: number;
  periodPartialReturnOrderCount: number;
  periodExchangedOrderCount: number;
  endingOpenOrderCount: number;
  endingOpenQuantity: number | null;
  periodFirstCoHeldOrderCount: number;
  periodCoHeldOrderCount: number;
  periodCoHeldDurationMillis: string;
  periodAnyMemberHeldDurationMillis: string;
  periodMemberQuantityHeldDurationMillis: string;
  holdingEvidenceStatus: CompositionHoldingEvidenceStatus;
  periodSameBatchCoHeldCount: number;
  periodMultiPickupCoHeldCount: number;
  periodCumulativeNeverCoHeldCount: number;
  periodSoloRentalCount: number;
  periodPartialMembersCount: number;
  periodInsufficientQtyCount: number;
  periodIncompleteEvidenceCount: number;
  periodCashOnlyHistoricalOrderCount: number;
  versionContributions: CompositionTrendVersionFulfillmentContribution[];
  handoverGapCount: number;
  gaps: string[];
  dedupeNote: string;
}

/** 换件前后版本经营效果对比所需的高保真单版本经营摘要。 */
export interface CompositionRevisionOperatingSummary {
  revision: number;
  label: string;
  action: "register" | "revise";
  effectiveFrom: string;
  effectiveTo: string | null;
  endedBy: CompositionVersionEnding;
  observedStartAt: string;
  observedEndAt: string;
  /** 本版在查询趋势区间内截至观察时点的精确有效经营毫秒数与天数（保留 2 位小数）。 */
  effectiveMillis: string;
  effectiveOperatingDays: number;
  /** 无来源缺口、无待归属且全员币种明确的月份覆盖的精确毫秒数与可信天数。 */
  trustedMillis: string;
  trustedCoverageDays: number;
  memberCount: number;
  memberKeys: Array<{
    kind: "asset" | "lot";
    id: string;
    label: string;
    quantity: number;
    unit: string;
    locationId: string;
    itemGroupId: string;
  }>;
  changes: CompositionMemberChange[];
  groups: CompositionAccountingGroup[];
  unassignedCount: number;
  unassignedSummary: CompositionUnassignedGroup[];
  fulfillment: {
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
  };
  gaps: string[];
}

export interface CompositionTrendMonth {
  month: string;
  startAt: string;
  endAt: string;
  hasVersionSwitch: boolean;
  isPartialMonth: boolean;
  isCurrentUnfinishedMonth: boolean;
  hasLateRecordedFacts: boolean;
  activityStatus: CompositionTrendActivityStatus;
  closedStatus: CompositionTrendClosedStatus;
  amountOnlyAdjustmentCount: number;
  gapOnlyAdjustmentCount: number;
  amountAndGapAdjustmentCount: number;
  gapAdjustmentCount: number;
  versions: CompositionTrendVersionSlice[];
  groups: CompositionAccountingGroup[];
  unassignedCount: number;
  unassignedSummary: CompositionUnassignedGroup[];
  fulfillment: CompositionTrendFulfillmentMonth;
  gaps: string[];
  anomalies: CompositionTrendAnomaly[];
}

export interface CompositionAccountingTrendView {
  id: string;
  headRevision: number;
  label: string;
  status: "active" | "closed";
  closedAt: string | null;
  fromMonth: string;
  throughMonth: string;
  basis: typeof ASSET_REPORT_BASES[number];
  snapshotMode: CompositionSnapshotMode;
  timeZone: string;
  observedAt: string;
  previewToken: string;
  canExport: boolean;
  months: CompositionTrendMonth[];
  totals: CompositionAccountingGroup[];
  unassignedSummary: CompositionUnassignedGroup[];
  fulfillmentSummary: CompositionTrendFulfillmentSummary;
  revisionSummaries: CompositionRevisionOperatingSummary[];
  gaps: string[];
}

export interface CompositionTrendExportFullScopeReference {
  totalMonths: number;
  periodDistinctRentalOrderCount: number;
  handoverGapCount: number;
}

export interface CompositionAccountingTrendExport {
  exportKind: "composition_accounting_trend";
  exportScope: CompositionExportScope;
  appliedFilters: { anomaly?: CompositionTrendAnomaly };
  previewObservedAt: string;
  verifiedAt: string;
  exportedAt: string;
  aggregationRule: "do_not_double_count_composition_and_members";
  traceOnlySections: readonly string[];
  filteredTotals: CompositionAccountingGroup[] | null;
  fullScopeReference: CompositionTrendExportFullScopeReference | null;
  view: CompositionAccountingTrendView;
}

export type CompositionMoneyComparison =
  | { status: "comparable"; delta: number; ratio: number | null }
  | { status: "missing_base" | "missing_target" | "missing_both" };

/** 沿原正式货币精度工具比较同币种同税口径两期金额；任一侧缺失时拒绝虚构增减。 */
export function compareCompositionMoney(
  base: number | null | undefined,
  target: number | null | undefined,
): CompositionMoneyComparison {
  const hasBase = base !== null && base !== undefined && Number.isFinite(base);
  const hasTarget = target !== null && target !== undefined && Number.isFinite(target);
  if (!hasBase && !hasTarget) return { status: "missing_both" };
  if (!hasBase) return { status: "missing_base" };
  if (!hasTarget) return { status: "missing_target" };
  const delta = sumMoney([target, -base]);
  const ratio = base !== 0 ? roundRatio(delta / Math.abs(base)) : null;
  return { status: "comparable", delta, ratio };
}

export * from "./composition-efficiency";
export * from "./composition-comparison";
