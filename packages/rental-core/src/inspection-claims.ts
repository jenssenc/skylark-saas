/** 普通争议按原订单、检查和异常序号归档。案件记录事实和跟进，责任、费用、免赔和客户回应由原办理裁定。 */
import { z } from "zod";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { RentalCurrency, RentalInspectionRecord } from "./contracts";
import type { InsuranceClaimCustomerFunds, InsuranceClaimPartnerSources } from "./insurance-claim";
import type { InspectionClaimFundAllocationView } from "./inspection-claim-fund-links";

export const CLAIM_VIEW = "rental-core:claim:view";
export const CLAIM_MANAGE = "rental-core:claim:manage";
export const CLAIM_INCIDENTS = ["damage", "accident", "loss", "carrier_loss", "other"] as const;
export const CLAIM_ACTIONS = ["register", "link", "supplement", "verify_time", "close", "reopen"] as const;
export const CLAIM_GAPS = ["incident_unverified", "incident_conflict", "baseline_missing", "allocation_unknown",
  "charge_unverified", "waiver_unverified", "response_unverified"] as const;
export const claimOperationId = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
export const claimOrigin = z.object({ inspectionId: assetProfileId, exceptionIndex: z.number().int().min(0).max(2147483647) }).strict();
const reason = z.string().trim().min(1).max(1000);
const verifiedTime = z.object({ occurredAt: z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))), basis: reason }).strict();
const common = z.object({ operationId: claimOperationId, expectedRevision: z.number().int().min(1).max(2147483646),
  sourceVersion: z.string().regex(/^[a-f0-9]{64}$/u), reason, confirmed: z.literal(true) });
export const inspectionClaimCommand = z.discriminatedUnion("action", [
  common.extend({ action: z.literal("register"), expectedRevision: z.literal(0), source: claimOrigin,
    incident: z.enum(CLAIM_INCIDENTS), timing: verifiedTime.nullable() }).strict(),
  common.extend({ action: z.literal("link"), source: claimOrigin }).strict(),
  common.extend({ action: z.literal("supplement") }).strict(),
  common.extend({ action: z.literal("verify_time"), timing: verifiedTime }).strict(),
  common.extend({ action: z.literal("close"), resolution: reason, outstanding: reason }).strict(),
  common.extend({ action: z.literal("reopen") }).strict()
]);
export type InspectionClaimCommand = z.infer<typeof inspectionClaimCommand>;
/** 首次登记由服务端根据当前经办人与原操作确定案件身份。后续只接受已有案件。 */
export const inspectionClaimInput = z.object({ caseId: assetProfileId.nullable(), command: inspectionClaimCommand })
  .strict().refine(value => (value.caseId === null) === (value.command.action === "register"));
export type InspectionClaimInput = z.infer<typeof inspectionClaimInput>;
export type ClaimOrigin = z.infer<typeof claimOrigin>;
export type InspectionClaimAction = InspectionClaimCommand["action"];
export type ClaimGap = typeof CLAIM_GAPS[number];
type Exception = RentalInspectionRecord["exceptions"][number];
/** 只表达原裁定带来的应收或合同减免，不表示资金、押金抵扣或保险赔付。 */
export type ClaimInterest =
  | { kind: "order_receivable"; beneficiary: "lessor"; amount: number; chargeCode: string }
  | { kind: "liability_reduction"; beneficiary: "customer"; amount: number; occurrenceId: string };

/** 一项原服务发生项只展示一次。模拟和预留没有承保回执，不能产生受益方或赔款。 */
export interface ClaimProtection {
  kind: "damage_waiver" | "simulated" | "reserved" | "unverified";
  occurrenceId: string | null; serviceId: string | null; serviceVersion: string | null; termsVersion: string | null;
  startAt: string | null; endAt: string | null;
  limit: number | null; deductible: number | null; used: number | null; remaining: number | null;
  sources: ClaimOrigin[];
}
export interface InspectionClaimItem extends ClaimOrigin {
  revision: number; code: string; description: string; discoveredAt: string; stage: "pickup" | "return";
  /** 归还异常可核的交付时间下限。缺证或领取检查时为空。 */
  incidentNotBefore: string | null;
  baselineInspectionId: string | null; locationId: string; allocationId: string | null; quantity: number | null;
  itemGroupId: string | null; assetId: string | null; caseId: string | null; gaps: ClaimGap[];
  review: Exception["reviewStatus"]; liability: NonNullable<Exception["liability"]> | null;
  reviewedAt: string | null; reviewReason: string | null; incidentAt: string | null; incidentBasis: string | null;
  proposed: number | null; assessed: number | null; approved: number | null; chargeNet: number | null;
  interests: ClaimInterest[];
  charges: { code: string; amount: number }[];
  waiver: { decision: "covered" | "excluded"; occurrenceId: string | null; termsVersion: string | null;
    customerCeiling: number | null } | null;
  response: Exception["customerResponseStatus"] | null;
  responses: { decision: "confirmed" | "disputed"; respondedAt: string; reason: string }[];
  adjustments: { adjustedAt: string; reason: string; fromAmount: number; toAmount: number }[];
}
export interface InspectionClaimEvent {
  revision: number; action: InspectionClaimAction; recordedAt: string; recordedBy: string; reason: string;
  source: ClaimOrigin | null; timing: z.infer<typeof verifiedTime> | null; resolution: string | null; outstanding: string | null;
}
export interface InspectionClaimCase {
  id: string; revision: number; incident: typeof CLAIM_INCIDENTS[number]; state: "open" | "closed";
  discoveredAt: string; timing: InspectionClaimEvent["timing"]; history: InspectionClaimEvent[];
  gaps: ClaimGap[]; actions: Exclude<InspectionClaimAction, "register">[];
}
export interface InspectionClaimsView {
  orderId: string; orderNo: string; currency: RentalCurrency; sourceVersion: string; canRegister: boolean;
  protections: ClaimProtection[] | null;
  items: InspectionClaimItem[]; cases: InspectionClaimCase[];
}
/** 普通案件逐笔核对原订单收退。分款另核原核款权限，合作责任独立授权，均不代办资金。 */
export interface InspectionClaimFundsView {
  orderId: string; caseId: string; caseRevision: number; caseSourceVersion: string;
  /** 同次原资金读取中的订单更新时间。资金不完整时保留待核。 */
  sourceOrderUpdatedAt: string | null;
  currency: RentalCurrency; sourceVersion: string; gaps: string[];
  customerFunds: InsuranceClaimCustomerFunds | null; partner: InsuranceClaimPartnerSources | null;
  allocation?: InspectionClaimFundAllocationView;
}
export type InspectionClaimReceipt = { status: "unknown" } | {
  orderId: string; caseId: string; operationId: string; action: InspectionClaimAction;
} & ({ status: "committed"; revision: number; recordedAt: string } | { status: "rejected"; expectedRevision: number; message: string });
