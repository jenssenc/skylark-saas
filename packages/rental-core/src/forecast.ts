/** 经营预测的固定输入合同。订单是已观察预约，候补是独立证据，当前容量只认原库存服务。 */
import type { RentalCurrency, RentalInventoryMode } from "./contracts";
import type { WaitlistOperatingView } from "./waitlist-operating-insight";
import type { SystemDataScope } from "@rental-os/platform-contracts";
export * from "./forecast-advice";

export const FORECAST_VIEW = "rental-core:forecast:view";
export const FORECAST_RUN = "rental-core:forecast:run";
export const FORECAST_SOURCE_VERSION = "rental-forecast-sources-1";
export const FORECAST_SOURCE_LIMITS = Object.freeze({ orders: 1000, intents: 1000, itemGroups: 20, days: 366 });
export type ForecastSourceKind = "orders" | "prices" | "waitlist" | "capacity" | "costs" | "calendar" | "external";
export type ForecastSourceState = "observed" | "partial" | "missing" | "not_requested" | "not_authorized" | "unavailable";
export interface ForecastSourceCoverage {
  source: ForecastSourceKind; state: ForecastSourceState; rows: number | null;
  occurredFrom: string | null; occurredBefore: string | null; knownThrough: string;
  /** 采用原身份去重。来源不全时不能将空数组解释为零需求或零成本。 */
  identity: string; gaps: string[];
}
export interface ForecastSourceQuery {
  /** 创建日期的半开区间。预订的实际目标租期另存于每份原件。 */
  from: string; before: string; asOf?: string; locationId: string; itemGroupIds: string[];
  include?: Array<"waitlist" | "costs">;
  /** 当前观察的未来区间，不可用于重建过去的可承诺量。 */
  capacity?: { startAt: string; endAt: string };
}
export interface ForecastOriginalPrice {
  currency: RentalCurrency; taxRate: number | null; rentalAmount: number; payableAmount: number;
  depositAmount: number; preAuthAmount: number; pricingPlanVersion: string; ruleVersion: string;
  /** 原报价使用的空间基础价。旧快照缺省，原件无可核版本时为 null，不能以当前价格回填。 */
  priceVersionId?: string | null; priceVersion?: string | null;
  calendarVersion: string | null; quoteCreatedAt: string;
  /** 原优惠与附加费用，缺省的历史件不以现行活动补齐。 */
  adjustments?: { discountAmount: number; couponAmount: number; serviceAmount: number; fulfillmentAmount: number;
    discountPlanIds: string[] | null; couponTemplate: { id: string; version: string } | null };
  /** 整单金额不能因多个商品行或缺件池重复累计，也不等同于实收或利润。 */
  scope: "order";
}
export interface ForecastOrderSource {
  orderId: string; quoteId: string; createdAt: string; knownAt: string | null; locationId: string;
  startAt: string | null; endAt: string | null;
  lines: Array<{ quoteLine: number; itemGroupId: string | null; pricingGroupId: string | null; quantity: number;
    inventoryMode: RentalInventoryMode | null; unit: string | null }>;
  price: ForecastOriginalPrice | null;
  /** updatedAt 晚于截止时不能把今天的取消/交付状态当作过去已知。 */
  lifecycle: { knownAt: string; status: string; cancelledAt: string | null; completedAt: string | null; actualStartAt: string | null } | null;
  gaps: string[];
}
export interface ForecastWaitlistSource {
  intentId: string; revision: number; createdAt: string; revisionAt: string;
  /** 同一客户与规范化需求的不可逆摘要，不披露客户身份或联系方式。 */
  demandIdentity: string; status: string; locationId: string; startAt: string; endAt: string;
  observedAt: string | null; originalMissing: Array<{ itemGroupId: string; missingQuantity: number | null }>;
  conversion?: { state: "observed"; orderId: string; createdAt: string; cancelledAt: string | null; associationPending: boolean }
    | { state: "unknown" | "not_observed" };
  gaps: string[];
}
export interface ForecastCapacitySource {
  observedAt: string; startAt: string; endAt: string; locationId: string;
  lines: Array<{ itemGroupId: string; inventoryMode: RentalInventoryMode; availableQuantity: number; reasons: string[] }>;
  /** 原库存已扣除的占用不再由预测服务二次扣减。本观察不锁货。 */
  source: "rental.readAvailabilityInTransaction";
}
export interface ForecastSourceInput {
  /** 固定输入形成时的授权边界。旧件缺省时保留原件，覆盖范围须单独核对。 */
  visibility?: { dataScope: SystemDataScope; locationIds: readonly string[] | null };
  version: typeof FORECAST_SOURCE_VERSION; from: string; before: string; asOf: string; capturedAt: string;
  tenantId: string; workspaceId: string; locationId: string; itemGroupIds: string[]; timeZone: string;
  /** 摘要绑定本次全部公开投影和覆盖说明，不包含可自行使用的授权凭据。 */
  inputSha256: string; coverage: ForecastSourceCoverage[];
  orders: ForecastOrderSource[]; waitlist: ForecastWaitlistSource[]; capacity: ForecastCapacitySource | null;
  costs: Array<{ result: WaitlistOperatingView; sourceVersion: string }>;
  interpretation: { demand: "observed_order_bookings"; waitlist: "separate_unfulfilled_intents";
    price: "original_quote_order_amounts"; capacity: "owner_observation"; missingIsZero: false };
}

export interface ForecastCaptureInput { operationId: string; input: ForecastSourceQuery }
export interface ForecastRunReference { runId: string; operationId: string; inputSha256: string; createdAt: string }
export interface ForecastCaptureReceipt extends ForecastRunReference { state: "committed"; action: "capture" }
export interface ForecastEvaluationInput { operationId: string; sourceRunId: string; horizonDays: number }
export interface ForecastMetric {
  /** quoted_rent 取原报价 rentalAmount，保留税口径；不是净实收或利润。 */
  key: string; kind: "bookings" | "requested_quantity" | "quoted_rent"; itemGroupId: string | null;
  unit: string; currency: RentalCurrency | null; taxRate: number | null;
}
export interface ForecastPoint {
  date: string; value: number; baseline: number; lower: number | null; upper: number | null;
  /** 来自同一 horizon 的历史绝对残差，仅表示经验区间，不声明概率保证。 */
  interval: "empirical_absolute_residual" | "unavailable";
  intervalSamples?: number;
}
export type ForecastMethod = "trailing_7_day_mean" | "same_weekday_4_week_mean";
/** 只用原点已知结果作出的估计。原点过后的实际值只能用于核对。 */
export interface ForecastOriginEstimate {
  method: ForecastMethod; value: number; selectionSamples: number; validationSamples: number;
  intervalSamples: number; lower: number | null; upper: number | null;
}
export interface ForecastBacktestPoint {
  origin: string; date: string; horizonDay: number; actual: number; baseline: number; candidate: number;
  /** 旧评估没有原点选模记录，不能按最终选择补算。偏差为预测减实际。 */
  assessment?: ForecastOriginEstimate & {
    actualKnownAt: string; bias: number; absoluteError: number; covered: boolean | null; includedInQuality: boolean;
  };
}
export interface ForecastBacktestGap {
  origin: string; date: string; horizonDay: number;
  reason: "training_day_unverified" | "target_day_unverified" | "pricing_or_rule_version_changed" | "original_price_version_missing";
  /** 训练完整但目标观察缺失时仍保留当时预测，不计入质量与区间统计。 */
  estimate?: ForecastOriginEstimate; baseline?: number; candidate?: number;
}
export interface ForecastQuality {
  observations: number; meanAbsoluteError: number | null; meanBias: number | null;
  baselineMeanAbsoluteError: number | null; candidateMeanAbsoluteError: number | null;
  empiricalCoverage: number | null;
  intervalObservations?: number; intervalHits?: number;
}
export interface ForecastSeries {
  metric: ForecastMetric; state: "forecast" | "baseline" | "insufficient";
  validatedHorizonDays: number;
  selected: ForecastMethod | "none";
  observed: Array<{ date: string; value: number | null }>; forecast: ForecastPoint[];
  backtest: ForecastBacktestPoint[]; backtestGaps?: ForecastBacktestGap[]; quality: ForecastQuality; gaps: string[];
}
export interface ForecastEvaluation {
  version: "rental-forecast-baseline-1"; sourceRunId: string; sourceInputSha256: string;
  cutoff: string; timeZone: string; horizonDays: number; maxValidatedHorizonDays: number;
  parameters: { granularity: "business_day"; trainingDays: 28; baselineDays: 7; weekdaySamples: 4;
    maxOrigins: 35; minOriginsPerHorizon: 7; residualQuantile: 0.9; intervalGuarantee: "empirical_only";
    /** 缺省为旧件。第 2 版核迟到原件所在日，第 3 版同时核训练窗口起点当时是否已可知。 */
    samplePolicy?: "complete_known_day_2" | "complete_known_day_3";
    /** 历史评估没有该参数，其原统计只按旧口径展示。 */
    evaluationPolicy?: "rolling_origin_1";
    /** 旧评估只比较计价方案和规则。新评估同时核原报价冻结的基础价编号与版本。 */
    pricePolicy?: "frozen_price_version_1" };
  /** 所有训练窗口与回测原点均在固定截止之前；候补和当前容量不加入订单序列。 */
  target: "observed_visible_booking_creation"; series: ForecastSeries[]; gaps: string[];
}
export interface ForecastEvaluationReceipt extends ForecastRunReference { state: "committed"; action: "evaluate" }
export interface ForecastEvaluationRun extends ForecastRunReference {
  version: "rental-forecast-run-1"; algorithm: "rental-forecast-baseline-1"; evaluation: ForecastEvaluation;
}
export interface ForecastSourceRun extends ForecastRunReference {
  version: "rental-forecast-run-1"; algorithm: "source-snapshot-1"; input: ForecastSourceInput;
}
export type ForecastRun = ForecastSourceRun | ForecastEvaluationRun;
export type ForecastOriginal = ForecastCaptureReceipt | ForecastEvaluationReceipt | { state: "unknown"; operationId: string; retryable: false };
export interface ForecastRunListQuery { locationId: string; before?: { createdAt: string; runId: string } }
export interface ForecastRunPage { rows: Array<ForecastRunReference & { asOf: string; from: string; before: string; algorithm: ForecastRun["algorithm"] }>;
  next: ForecastRunListQuery["before"] | null }
