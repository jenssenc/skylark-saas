/** 保险报案、理赔核定和赔款核实各自保留原件。操作仅接受既有订单、案件、保单和材料引用。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { claimOperationId, claimOrigin } from "./inspection-claims";
import { insuranceBinding, insuranceHash, insuranceTime, insurancePolicy } from "./rental-insurance";
import { roundMoney, sumMoney } from "./money";
import type { RentalCurrency, RentalFundingAction, RentalFundingInstrument } from "./contracts";
import type { ClaimOrigin, InspectionClaimItem } from "./inspection-claims";
import type { PartnerClaimReference, PartnerSettlement, PartnerSettlementSource, PartnerTerms } from "./partner-assets";

export const CLAIM_SUBMIT = "rental-core:claim:submit";
export const CLAIM_VERIFY = "rental-core:claim:verify-payment";
export const INSURANCE_CLAIM_ACTIONS = ["report", "supplement", "reopen"] as const;
export const INSURANCE_CLAIM_STATES = ["reported", "investigating", "materials_requested", "approved", "partial", "denied", "closed"] as const;
const reference = z.string().trim().min(1).max(191);
const reason = z.string().trim().min(1).max(1000);
const amount = z.number().finite().min(0).max(9999999999.99).refine(value => roundMoney(value) === value);
const money = amount.refine(value => value > 0);
const common = { operationId: claimOperationId, expectedRevision: z.number().int().min(0).max(2147483646),
  sourceVersion: insuranceHash, confirmed: z.literal(true), reason };
const material = z.object({ materialId: insuranceHash, contentHash: insuranceHash }).strict();
export const claimSubmission = z.object({ ...common, action: z.enum(INSURANCE_CLAIM_ACTIONS),
  recipient: reference, permissionReference: reason, requirementId: reference.nullable(),
  materials: z.array(material).min(1).max(50).refine(list => new Set(list.map(m => m.materialId)).size === list.length)
}).strict();
export type ClaimSubmission = z.infer<typeof claimSubmission>;
export const claimPaymentCheck = z.object({ ...common, requestId: z.string().uuid(), transactionId: reference,
  transactionVersion: insuranceHash }).strict();
export type ClaimPaymentCheck = z.infer<typeof claimPaymentCheck>;

/** 只有受信保险人回传的逐项核定和交易原件才可进入核对，客户端不能报金额、币种或收款人。 */
export const insuranceClaimPayment = z.object({ transactionId: reference, occurredAt: insuranceTime, amount: money,
  direction: z.enum(["payment","recovery"]), originalTransactionId: reference.nullable(),
  beneficiary: z.enum(["tenant","order_customer","repairer"]), recipientId: reference,
  authorityReference: reason, currency: insurancePolicy.shape.currency, evidenceReference: reason
}).strict();
export type InsuranceClaimPayment = z.infer<typeof insuranceClaimPayment>;
export const claimProviderEvidence = z.object({ requestId: z.string().uuid(), requestHash: insuranceHash,
  binding: insuranceBinding, policyNo: reference, policyVersion: reference, limitId: reference,
  externalClaimId: reference, sequence: z.number().int().positive().max(2147483647), eventId: reference,
  occurredAt: insuranceTime, observedAt: insuranceTime, state: z.enum(INSURANCE_CLAIM_STATES),
  requirementId: reference.nullable(), reason, evidenceReference: reason,
  currency: insurancePolicy.shape.currency, approved: amount.nullable(),
  // 支付和追回均为原案件截至本次凭据的累计清单，后续版本不得抹去已核实的交易。
  payments: z.array(insuranceClaimPayment).max(200),
  decisions: z.array(z.object({ source: claimOrigin, amount, decisionReference: reason }).strict()).max(100)
}).strict();
export type ClaimProviderEvidence = z.infer<typeof claimProviderEvidence>;
/** 重复回调返回首次记录的修订，较旧事件只告知已由新原件覆盖。 */
export interface InsuranceClaimCallbackReceipt {
  status: "recorded" | "superseded"; orderId: string; caseId: string; insuranceId: string;
  requestId: string; eventId: string; sequence: number; revision: number; recordedAt: string;
}
export const coveredLoss = z.object({ source: claimOrigin, allocationId: assetProfileId,
  itemGroupId: assetProfileId, assetId: assetProfileId.nullable(), quantity: z.number().int().positive(),
  assessed: amount.nullable(), customerCharge: amount.nullable(), waiverReduction: amount.nullable()
}).strict();
export type CoveredLoss = z.infer<typeof coveredLoss>;
export const claimRequest = z.object({ orderId: assetProfileId, caseId: assetProfileId, insuranceId: z.string().uuid(),
  policyVersion: reference, policyNo: reference, limitId: reference, incidentAt: insuranceTime,
  currency: insurancePolicy.shape.currency, losses: z.array(coveredLoss).min(1).max(100),
  requestId: z.string().uuid(), requestHash: insuranceHash, binding: insuranceBinding, externalClaimId: reference.nullable(),
  action: claimSubmission.shape.action, requirementId: reference.nullable(), materials: claimSubmission.shape.materials,
  recipient: reference, permissionReference: reason, operationId: claimOperationId
}).strict();
export type InsuranceClaimAction = ClaimSubmission["action"] | "verify_payment";
export interface InsuranceClaimReceipt {
  status: "committed"; orderId: string; caseId: string; insuranceId: string; operationId: string;
  revision: number; recordedAt: string; requestId: string; action: InsuranceClaimAction;
}
export type InsuranceClaimOriginal = InsuranceClaimReceipt | { status: "unknown"; retryable: false };
/** expectedRevision 沿分款账修订，sourceVersion 沿本次辅助来源摘要；写入方逐次核原回执、合同及跨案累计份额。 */
export const claimFundReference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("insurance_transaction"), insuranceId: z.string().uuid(), transactionId: reference,
    version: insuranceHash }).strict(),
  z.object({ kind: z.literal("customer_funding_event"), eventId: assetProfileId, version: insuranceHash }).strict()
]);
export const claimFundLink = z.object({ ...common, currency: insurancePolicy.shape.currency, reference: claimFundReference,
  contractReference: reason, unrelatedAmount: amount,
  allocations: z.array(z.object({ source: claimOrigin, inspectionRevision: z.number().int().positive(), amount: money,
    purpose: z.enum(["same_loss", "independent_cost"]) }).strict()).max(100)
    .refine(rows => new Set(rows.map(row => JSON.stringify([row.source, row.purpose]))).size === rows.length)
}).strict();
export type ClaimFundReference = z.infer<typeof claimFundReference>;
export type ClaimFundLink = z.infer<typeof claimFundLink>;
/** 费用裁定只消耗已核实、明确属于同一损失的租赁商实赔。此命令不代办收退款。 */
export const claimChargeReduction = z.object({ ...common, source: claimOrigin, inspectionRevision: z.number().int().positive(),
  caseRevision: z.number().int().positive(), transactionId: reference, transactionVersion: insuranceHash,
  currency: insurancePolicy.shape.currency, contractReference: reason, amount: money }).strict();
export type ClaimChargeReduction = z.infer<typeof claimChargeReduction>;
export const claimReductionReceipt = z.object({ orderId: assetProfileId, caseId: assetProfileId, insuranceId: z.string().uuid(),
  operationId: claimOperationId, source: claimOrigin, transactionId: reference }).strict();
const committedReduction = claimReductionReceipt.extend({ status: z.literal("committed"), inspectionRevision: z.number().int().positive(),
  sequence: z.number().int().positive(), fromAmount: money, toAmount: amount, amount: money,
  currency: insurancePolicy.shape.currency, recordedAt: insuranceTime }).strict();
const matchesReduction = (row: Pick<z.infer<typeof committedReduction>, "fromAmount" | "toAmount" | "amount">) =>
  sumMoney([row.fromAmount, -row.toAmount]) === row.amount;
export const claimReductionResult = z.discriminatedUnion("status", [
  committedReduction,
  claimReductionReceipt.extend({ status: z.literal("rejected"), message: reason }).strict()
]).refine(row => row.status === "rejected" || matchesReduction(row));
export type ClaimReductionResult = z.infer<typeof claimReductionResult>;
export type ClaimReductionOriginal = ClaimReductionResult | { status: "unknown"; retryable: false };
/** 缺少合同、来源或金额的旧投影只供读取，不能从应付或核定额推算可操作额度。 */
export const claimReductionReviewSchema = z.object({
  sourceVersion: insuranceHash, blocked: reason.nullable(),
  options: z.array(claimChargeReduction.pick({ source: true, transactionId: true, transactionVersion: true, currency: true,
    inspectionRevision: true, contractReference: true }).extend({ currentCharge: money, maximum: money })
    .refine(row => row.maximum <= row.currentCharge)),
  history: z.array(committedReduction.omit({ operationId: true }).extend({ contractReference: reason, reason }).refine(matchesReduction))
}).strict().refine(review => review.blocked === null || !review.options.length);
export type ClaimReductionReview = z.infer<typeof claimReductionReviewSchema>;
const fundReceiptTarget = { orderId: assetProfileId, caseId: assetProfileId, insuranceId: z.string().uuid(), operationId: claimOperationId };
export const claimFundLinkReceipt = z.discriminatedUnion("status", [
  z.object({ ...fundReceiptTarget, status: z.literal("committed"), revision: z.number().int().positive(), recordedAt: insuranceTime }).strict(),
  z.object({ ...fundReceiptTarget, status: z.literal("rejected"), expectedRevision: common.expectedRevision, message: reason }).strict()
]);
export type InsuranceClaimFundReceipt = z.infer<typeof claimFundLinkReceipt>;
export type InsuranceClaimFundOriginal = InsuranceClaimFundReceipt | { status: "unknown"; retryable: false };
/** 只读口接原写入方已核过官方回执的当前分款版，历史继续归原操作账。 */
export const insuranceClaimFundLinks = z.object({ orderId: assetProfileId, caseId: assetProfileId, insuranceId: z.string().uuid(),
  revision: z.number().int().min(0).max(2147483647), sourceVersion: insuranceHash,
  correctionRequired: z.literal(true).optional(),
  links: z.array(z.object({ revision: z.number().int().positive(), recordedAt: insuranceTime, input: claimFundLink }).strict()).max(400)
}).strict();
export type InsuranceClaimFundLinks = z.infer<typeof insuranceClaimFundLinks>;
export interface InsuranceClaimFundAllocation {
  source: ClaimOrigin; inspectionRevision: number; amount: number;
  basis: "single_loss_request" | "original_transaction" | "recorded_reference";
  purpose: "same_loss" | "independent_cost" | null; contractReference: string | null; linkRevision: number | null;
  /** 同案只读勾稽中的原分款账。普通账没有保险身份，修订仍归各自原账。 */
  recordedIn?: { caseId: string; insuranceId: string | null };
}
export interface InsuranceClaimFundLine {
  reference: ClaimFundReference; amount: number; currency: RentalCurrency; occurredAt: string;
  instrument: "insurance" | RentalFundingInstrument;
  direction: "payment" | "recovery" | "receipt" | "refund" | "capture";
  beneficiary: InsuranceClaimPayment["beneficiary"]; verified: boolean;
  original: ClaimFundReference | null; allocations: InsuranceClaimFundAllocation[];
  unrelatedAmount: number | null; unassignedAmount: number; gaps: string[];
}
export interface InsuranceClaimLossFunds {
  source: ClaimOrigin; inspectionRevision: number; currency: RentalCurrency; assessed: number | null; customerCharge: number | null;
  waiverReduction: number | null;
  /** 对应受益方或客户仍有无法定向的原款、退回或缺证时，整组净额保留 null。 */
  insurance: Record<InsuranceClaimPayment["beneficiary"], { paid: number; recovered: number; net: number } | null>;
  customer: { received: number; refunded: number; captured: number; net: number } | null;
  /** 沿原费用与复核顺序核对首次裁定和实际变动。核减原因及与赔款的关系继续沿原裁定依据。旧版可省略。 */
  customerLiability?: { initialCharge: number; currentCharge: number; reduced: number; increased: number;
    reviewedAt: string; adjustments: InspectionClaimItem["adjustments"] } | null;
  /** 只累计有明确合同的同损失原款。refundPending 沿当前原应付核对，费用或资金缺证时为 null。旧版可省略。 */
  customerSameLoss?: { received: number; captured: number; refunded: number; net: number; refundPending: number | null } | null;
  /** 已核同损失客户净实付超过当前原应付的余额。仅按明确合同份额核对，缺证为 null，旧版可省略。 */
  customerOverpayment?: number | null;
  partner: { responsibility: number | null; references: Array<{ lineKey: string; revision: number; amount: number }> } | null;
  /** 当前可见、明确归本损失且有合同依据的租赁商实得及超核损额，完整性另见 gaps。 */
  tenantCompensation: number | null; compensationExcess: number | null; gaps: string[];
}
/** 原订单资金只按原交易列示。没有逐损失分款依据时，整单余额不能充当本案已收或已退。 */
export interface InsuranceClaimCustomerFunds {
  orderId: string; caseId: string; currency: RentalCurrency; sourceVersion: string; amountScope: "order";
  source: "persisted_original_funding_domain"; consistency: "repeatable_read_snapshot_not_provider_refresh";
  coverage: "complete_within_200_row_caps";
  losses: Array<{ source: ClaimOrigin; inspectionRevision: number; assessed: number | null; customerCharge: number | null;
    charges: InspectionClaimItem["charges"]; adjustments: InspectionClaimItem["adjustments"];
    waiverReduction: number | null; response: InspectionClaimItem["response"]; gaps: string[] }>;
  events: Array<{ id: string; instrument: RentalFundingInstrument; action: RentalFundingAction; amount: number;
    currency: RentalCurrency; occurredAt: string; recordedAt: string; originalEventId: string | null;
    accounting: "original_recorded_funds" | "simulation_or_unverified_not_real_funds";
    receipt: { kind: "online_payment" | "online_refund" | "offline_registration" | "offline_disposition";
      id: string; originalId: string | null; revision: number | null; status: string } | null;
    amountScope: "order"; gaps: string[] }>;
  pending: Array<{ kind: "payment" | "refund" | "offline_registration"; id: string; originalPaymentId: string | null;
    amount: number; currency: RentalCurrency; status: string; recordedAt: string }>;
  rental: { collected: number; refunded: number; netReceived: number } | null;
  /** 整单 captured 是净抵扣。逐损失仍按原抵扣、实际退款和净额分列。 */
  deposit: { collected: number; captured: number; refunded: number; balance: number; captureRefunded?: number } | null;
  preauthorization: { frozen: number; captured: number; released: number; balance: number } | null;
  gaps: string[];
}
export interface InsuranceClaimPartnerReference {
  lineKey: string; revision: number; operationId: string; recordedAt: string; termsRevision: number;
  caseRevision: number; inspectionRevision: number; sourceVersion: string; incidentAt: string;
  allocationId: string; quantity: number; amount: number; deduction: PartnerClaimReference["deduction"];
  state: "resolved" | "disputed" | "superseded"; gaps: string[];
}
export interface InsuranceClaimPartnerLine {
  key: string; agreementId: string; agreementRevision: number; receiptId: string; settlementId: string; lineId: string;
  target: PartnerSettlement["lines"][number]["target"]; month: string; currency: RentalCurrency; termsRevision: number;
  status: PartnerSettlement["status"]; disputed: boolean; confirmed: boolean; confirmedAt: string | null;
  fee: PartnerTerms["fee"]; base: number | null; share: NonNullable<PartnerSettlement["lines"][number]["share"]> | null;
  deductions: number | null; payable: number | null; previouslyConfirmed: number; difference: number | null;
  paid: number | null; outstanding: number | null;
  sources: Array<Pick<PartnerSettlementSource, "kind" | "sourceId" | "key" | "revision" | "amount" | "occurredAt" | "recordedAt" | "workIncludedTax">>;
  payments: Array<{ id: string; revision: number; action: "pay" | "reverse_payment"; originalPaymentId: string | null;
    amount: number; paymentAmount: number; currency: RentalCurrency; occurredAt: string; recordedAt: string }> | null;
  amountScope: "settlement_line"; gaps: string[];
}
export interface InsuranceClaimPartnerSources {
  orderId: string; caseId: string; currency: RentalCurrency; sourceVersion: string;
  losses: Array<{ source: ClaimOrigin; allocationId: string | null; quantity: number | null; assessed: number | null;
    liability: InspectionClaimItem["liability"]; references: InsuranceClaimPartnerReference[]; gaps: string[] }>;
  lines: InsuranceClaimPartnerLine[];
}
/** 两类内部来源各核独立读权。交易仍归原受益方，未有原引用时不以同额或同时间推定核销。 */
export interface InsuranceClaimFundSources {
  /** 只有同时具备原核款与费用裁定权的经办人可读。历史回复缺此字段时不可推断可核减。 */
  chargeReductions?: ClaimReductionReview;
  sourceVersion: string; customerFunds: InsuranceClaimCustomerFunds | null; partner: InsuranceClaimPartnerSources | null;
  transactions: Array<{ requestId: string; transactionId: string; originalTransactionId: string | null;
    beneficiary: InsuranceClaimPayment["beneficiary"]; verified: boolean; amountScope: "insurance_case"; gaps: string[] }>;
  gaps: string[];
  /** 与受权分款原账核对同一修订和跨案占用。待更正时只保留原款明细，逐项净额暂不成立。 */
  linkRevision?: number; linkSourceVersion?: string; correctionRequired?: true;
  allocations?: InsuranceClaimFundLine[]; losses?: InsuranceClaimLossFunds[];
  /** 编辑仍沿 allocations 和本保单修订。此数组按原交易去重，只供同案资金勾稽读取。 */
  reconciliationAllocations?: InsuranceClaimFundLine[];
  /** complete 仅说明获权原账读取范围完整，各笔是否已核仍沿明细及缺口。 */
  reconciliationScope?: { kind: "case_customer_and_insurance"; complete: boolean; sourceVersion: string };
}
export interface InsuranceClaimDetail {
  orderId: string; caseId: string; insuranceId: string; revision: number; sourceVersion: string;
  caseRevision: number; insuranceRevision: number; incidentAt: string | null; losses: CoveredLoss[];
  policy: Pick<z.infer<typeof insurancePolicy>, "policyNo" | "policyVersion" | "sumInsured" | "deductible" | "currency"> | null;
  recipient: { id: string; name: string } | null;
  materials: Array<z.infer<typeof material> & { source: z.infer<typeof claimOrigin> }>;
  allowed: ClaimSubmission["action"][]; gaps: string[]; canVerify: boolean;
  /** 兼容仅能查询最后一轮的客户端。只反映 latestRequestId 的当前查询许可。 */
  canQuery: boolean;
  latestRequestId: string | null;
  /** 当前原单、主体及各申请绑定下可向保险人查询的原号。空数组为无许可，旧回复缺省不授予旧轮查询权。 */
  queryableRequestIds?: string[];
  pending: { requestId: string; action: ClaimSubmission["action"]; status: "dispatching" | "unknown" } | null;
  decision: { externalClaimId: string; state: ClaimProviderEvidence["state"]; requirementId: string | null;
    approved: number | null; reason: string; observedAt: string; decisions: ClaimProviderEvidence["decisions"] } | null;
  history: Array<{ revision: number; recordedAt: string; action: InsuranceClaimAction | "observation" | "unknown";
    requestId: string; state?: ClaimProviderEvidence["state"]; evidenceReference?: string; reason?: string;
    /** 原申请中已确认的接收方与清单。仅在当前仍可核对全部原材料时返回，不证明保险人已收件。 */
    submission?: { caseRevision: number; policyVersion: string; recipient: { id: string; name: string };
      materials: InsuranceClaimDetail["materials"] };
    /** 原申请的最高事件序号和当前案件决定各自核对，均不按本地到达顺序推断。 */
    observation?: { sequence: number; occurredAt: string; observedAt: string; receiptStatus: InsuranceClaimCallbackReceipt["status"];
      latestForRequest: boolean; currentDecision: boolean } }>;
  /** 同一原限额的已核可用余额。未决、跨案不明或超额时为 null，真实用尽才为零。 */
  remainingLimit: number | null;
  /** 跨原申请累计去重。冲突不抹去原核款时间，但不再作为可用款。 */
  payments: Array<InsuranceClaimPayment & { requestId: string; transactionVersion: string; verifiedAt: string | null;
    conflict?: boolean }>;
  verified: { tenant: number | null; order_customer: number | null; repairer: number | null } | null;
  /** 应收只沿原复核，保险只读原收款人已核交易。需要逐笔复核的客户资金不能当成已退。 */
  reconciliation: { assessed: number | null; customerCharge: number | null; verifiedTenantPayment: number | null;
    reviewRequired: boolean; reasons: string[]; sources?: InsuranceClaimFundSources } | null;
}
