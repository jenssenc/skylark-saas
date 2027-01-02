/** 普通案件的原款关联合同。只确认已发生的资金份额，责任、费用和实际收退仍沿原业务办理。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { claimFundLink, claimFundReference, type InsuranceClaimFundLine, type InsuranceClaimLossFunds } from "./insurance-claim";
import { insuranceHash, insuranceTime } from "./rental-insurance";
import type { RentalCurrency } from "./contracts";

export const inspectionClaimFundLink = claimFundLink.extend({
  reference: claimFundReference.options[1]
}).strict();
export type InspectionClaimFundLink = z.infer<typeof inspectionClaimFundLink>;
const target = { orderId: assetProfileId, caseId: assetProfileId, operationId: inspectionClaimFundLink.shape.operationId };
export const inspectionClaimFundReceipt = z.discriminatedUnion("status", [
  z.object({ ...target, status: z.literal("committed"), revision: z.number().int().positive(), recordedAt: insuranceTime }).strict(),
  z.object({ ...target, status: z.literal("rejected"), expectedRevision: inspectionClaimFundLink.shape.expectedRevision,
    message: z.string().trim().min(1).max(1000) }).strict()
]);
export type InspectionClaimFundReceipt = z.infer<typeof inspectionClaimFundReceipt>;
export type InspectionClaimFundOriginal = InspectionClaimFundReceipt | { status: "unknown"; retryable: false };
export const inspectionClaimFundLinks = z.object({ orderId: assetProfileId, caseId: assetProfileId,
  revision: z.number().int().nonnegative().max(2147483647), sourceVersion: insuranceHash,
  correctionRequired: z.literal(true).optional(),
  links: z.array(z.object({ revision: z.number().int().positive(), recordedAt: insuranceTime,
    input: inspectionClaimFundLink }).strict()).max(400)
}).strict();
export type InspectionClaimFundLinks = z.infer<typeof inspectionClaimFundLinks>;
/** sourceVersion 绑定同次原案、客户原款、获权合作来源及跨案分款。净额缺证保持 null。 */
export interface InspectionClaimFundAllocationView {
  orderId: string; caseId: string; caseRevision: number; currency: RentalCurrency; sourceVersion: string;
  links: InspectionClaimFundLinks; allocations: InsuranceClaimFundLine[]; losses: InsuranceClaimLossFunds[]; gaps: string[];
}
