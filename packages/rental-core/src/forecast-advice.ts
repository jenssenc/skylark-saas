/** 经营建议及原动作准备。建议不授予执行权，不占库存、不改价格、不处置资产或收付款。 */
import type { AssetPeriodTarget } from "./asset-accounting-period";
import type { AssetExitSource } from "./asset-exit";
import type { PreventiveExecution } from "./preventive-execution";
import type { PartnerInput } from "./partner-assets";
import type { SaveRentalMarketingPlanDraftRequest } from "./contracts";
import type { DispatchRentalAssetTransferRequest } from "./asset-transfers";

export const FORECAST_ADVISE = "rental-core:forecast:advise";
export const FORECAST_ADOPT = "rental-core:forecast:adopt";
export const FORECAST_ADVICE_KINDS = ["replenish", "transfer", "maintenance", "asset_exit", "pricing"] as const;
export type ForecastAdviceKind = typeof FORECAST_ADVICE_KINDS[number];
export interface ForecastAdviceGenerateInput {
  operationId: string; sourceRunId: string; evaluationRunId?: string; kind: ForecastAdviceKind; itemGroupId: string;
  /** 只指定要核的原对象，不能提交金额、供给、残值或建议结论。 */
  target?: AssetPeriodTarget; comparisonRunId?: string; preventivePlanId?: string; preventiveProjectId?: string; pricingPlanId?: string;
  partnerAgreementId?: string; marketingPlanId?: string; preventiveControlTypeCode?: string;
  /** 已确认的同向同型号运输成本原件；作为历史参考，不是本次运费或付款承诺。 */
  transportCostId?: string;
}
export interface ForecastAdviceVersion { adviceId: string; revision: number; adviceHash: string }
export interface ForecastAdviceCommand extends ForecastAdviceVersion { operationId: string }
export interface ForecastAdvicePrepareInput extends ForecastAdviceCommand { confirmed: true }
export interface ForecastAdviceObserveInput extends ForecastAdviceCommand { preparationId: string }
export interface ForecastAdviceListQuery { locationId: string; kind?: ForecastAdviceKind;
  before?: { createdAt: string; adviceId: string } }
export interface ForecastAdviceEvidence {
  sourceRunId: string; inputSha256: string; evaluationRunId: string | null; sourceAsOf: string; observedAt: string;
  /** 单位、币种及税口径不可混算。原金额只是原事实，不是建议售价或收益承诺。 */
  /** 本型号在源截止可核且未取消的原订单数。型号/当时状态缺失时保持 null。 */
  observedBookings: number | null; unfulfilledIntents: number | null; missingQuantity: number | null;
  availableQuantity: number | null; currency: string | null; contribution: number | null;
  residual: number | null; residualBasis: "original_depreciation_policy" | "unavailable";
  idleQuantityMillis: string | null; gaps: string[];
  /** 旧建议没有逐段闲置凭据，仍可读原记录。完整营业日和在册下限均以原分析窗口为准。 */
  idleWindow?: { startAt: string; endAt: string; timeZone: string; wholeBusinessDays: number;
    /** 旧版未留时点。新版本只认截至原运行时已登记的单件启用或批次生效。 */
    serviceStartedAt?: string | null;
    status: "continuous" | "interrupted" | "unverified"; minimumRegistered: number | null;
    remainingQuantity: number; unit: string; sourceRevision: number; ledgerMonth: string | null; evidenceHash: string };
  maintenance?: { planId: string; planRevision: number; projectId: string; cycleId: string;
    latestStartAt: string; startAt: string; plannedEndAt: string; capacityObservedAt: string };
  supply?: { agreementId: string; revision: number; expectedAt: string; startAt: string; endAt: string;
    plannedQuantity: number; currency: string; fee: PartnerInput<"draft">["terms"]["fee"] };
  pricing?: { planId: string; revision: number; ruleCount: number; publishedVersion: string | null;
    historicalQuotes: number; historyObservedAt: string };
  transfer?: { comparisonRunId: string; locationId: string; sourceAsOf: string; availableQuantity: number | null;
    transportCost: number | null; transportCurrency: string | null; travelMinutes: number | null;
    costBasis?: { costId: string; revision: number; transferId: string; recordedAt: string;
      scope: "historical_same_route_model"; paymentObserved: false } };
}
export interface ForecastAssetExitPreparation {
  kind: "asset_exit.propose"; objectId: string; operationId: string; expectedRevision: 0;
  prefill: { target: AssetExitSource["target"]; quantity: number };
  /** 原表单仍须用户明确填写处置方式、接收方及真实依据；出售价格不能由预测补造。 */
  requiresOriginalConfirmation: true;
}
export interface ForecastAdvicePreparation {
  preparationId: string; preparedAt: string; expiresAt: string; sourceHash: string;
  target: ForecastAssetExitPreparation | ForecastMaintenancePreparation | ForecastSupplyPreparation | ForecastMarketingPreparation | ForecastTransferPreparation;
}
export interface ForecastTransferPreparation {
  kind: "asset_transfer.dispatch"; objectId: string; operationId: string;
  /** 只准备指定原实物的调出。预计到达是原目标档期，不认作实际签收或已可出租。 */
  prefill: Omit<DispatchRentalAssetTransferRequest, "operationId" | "reason" | "confirmed">;
  requiresOriginalConfirmation: true;
}
export interface ForecastMaintenancePreparation {
  kind: "preventive.arrange"; operationId: string;
  /** 原安排表单须再次确认。不能跨项目改变管控、延期上限或原待办修订。 */
  prefill: Omit<Extract<PreventiveExecution, { action: "arrange"; assetId: string }>, "operationId" | "confirmed" | "reason">;
  requiresOriginalConfirmation: true;
}
export interface ForecastSupplyPreparation {
  kind: "partner.draft"; objectId: string; operationId: string;
  /** 只带回已有原草稿和费用条款，签署、接收和验收仍由原合作业务分别办理。 */
  prefill: Pick<PartnerInput<"draft">, "action" | "expectedRevision" | "terms">;
  requiresOriginalConfirmation: true;
}
export interface ForecastMarketingPreparation {
  kind: "marketing.save_draft"; objectId: string; operationId: string;
  /** 原规则只带回草稿。实际折扣、资格和发布仍由原营销业务及用户确认。 */
  prefill: Omit<SaveRentalMarketingPlanDraftRequest, "operationId" | "changeReason">;
  requiresOriginalConfirmation: true;
}
export interface ForecastAdviceEffect {
  state: "unknown" | "original_saved" | "effective" | "rejected" | "cancelled"; observedAt: string;
  /** 只取准备中分配的原对象/原号。unknown 不表示原业务失败或可重做。 */
  objectId: string | null; operationId: string; originalRevision: number | null; originalStatus: string | null;
  disposedQuantity: number | null; received: number | null; refunded: number | null; currency: string | null;
  causalAttribution: false; gaps: string[];
  /** 仅为养护原工单/管控的状态，预计结束不代表实际解除或重新可租。 */
  workOrderId?: string; controlId?: string | null;
  /** 同一原工单关联管控的实际修订；解除不代表当前可租。旧效果未取该原件时缺省。 */
  maintenanceControl?: { status: "active" | "cancelled" | "released"; revision: number; updatedAt: string; endedAt: string | null };
  /** 原运行与本次重核的同一完整租期，不等于单件管控时长。两次库存观察不作效果归因。 */
  maintenanceCapacity?: {
    locationId: string; itemGroupId: string; startAt: string; endAt: string;
    baselineObservedAt: string; baselineQuantity: number; observedAt: string; availableQuantity: number;
  };
  /** 原准备草稿可核激活后累计已验收量，不等于当前可租；未核到本次激活/验收保持 null。 */
  acceptedSupplyQuantity?: number | null;
  publishedVersion?: string;
  transfer?: { assetId: string; fromLocationId: string; toLocationId: string; dispatchedAt: string; endedAt: string | null };
  /** 仅说明本次有界读取的已登记运输成本，不保证全部费用已入账，也不等于实付。缺原件不补零。 */
  transportCosts?: { coverage: "observed" | "partial" | "not_observed" | "unavailable";
    records: Array<{ costId: string; revision: number; currency: string; amount: number }>; paymentObserved: false };
}
export interface ForecastAdvice extends ForecastAdviceVersion {
  version: "rental-forecast-advice-1"; kind: ForecastAdviceKind; itemGroupId: string; locationId: string;
  createdAt: string; updatedAt: string; expiresAt: string;
  /** 当前办理阶段；采用的当前结果另见 effect。历史修订保留当次保存的状态和原收据。 */
  state: "generated" | "viewed" | "prepared" | "effective" | "ignored" | "expired";
  readiness: "ready" | "needs_evidence" | "no_action";
  reason: string; assumptions: string[]; expectedImpact: string; invalidation: string[];
  parameters: Omit<ForecastAdviceGenerateInput, "operationId" | "sourceRunId" | "evaluationRunId">;
  evidence: ForecastAdviceEvidence; preparation: ForecastAdvicePreparation | null; effect: ForecastAdviceEffect | null;
  /** 准备成功与原业务生效分别记载。统计不能把 prepared 当成成交、入库或处置。 */
  actions: Array<"view" | "ignore" | "prepare" | "observe">;
}
export interface ForecastAdviceReceipt extends ForecastAdviceVersion {
  state: "committed"; action: "generate" | "view" | "ignore" | "prepare" | "observe"; operationId: string; occurredAt: string;
  preparationId?: string;
}
export type ForecastAdviceOriginal = ForecastAdviceReceipt | { state: "unknown"; operationId: string; retryable: false };
export interface ForecastAdvicePage { rows: ForecastAdvice[]; next: ForecastAdviceListQuery["before"] | null }
export interface ForecastAdviceHistoryQuery { adviceId: string; beforeRevision?: number }
export interface ForecastAdviceHistoryPage {
  /** 每项为该次原修订，不用当前正文覆盖历史。实时运输/资金另沿原结果观察读取。 */
  rows: Array<{ receipt: ForecastAdviceReceipt; advice: ForecastAdvice }>;
  nextBeforeRevision: number | null;
}
