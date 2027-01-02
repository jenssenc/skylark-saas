/** 服务端仅接收条款与原对象引用；报价主体、金额、商业配置与授权均从原域重新取得。 */
import { BadRequestException } from "@nestjs/common";
import { z } from "zod";
import { assetProfileId, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import type { RentalCycleTerms } from "./recurring-rental";

export const cycleOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
/** 服务端派生的提案原号与调用方操作号分域；不得放宽普通操作号。 */
export const cycleRescheduleProposal = z.string().regex(/^cycle-reschedule:[a-f0-9]{64}$/);
export const cycleHash = z.string().regex(/^[a-f0-9]{64}$/);
export const cycleId = assetProfileId;
const terms = z.object({
  quoteId: cycleId,
  pricing: z.enum(["installments", "per_cycle"]),
  cadence: z.union([z.object({ unit: z.literal("fixed_days"), days: z.number().int().min(1).max(366) }).strict(),
    z.object({ unit: z.enum(["calendar_month", "calendar_quarter", "monthly_anniversary", "yearly_anniversary"]) }).strict()]),
  proration: z.enum(["actual_days", "whole_period"]),
  issueLeadDays: z.number().int().min(0).max(366), dueLeadDays: z.number().int().min(0).max(366),
  liability: z.string().trim().min(1).max(2000), termination: z.string().trim().min(1).max(2000), renewal: z.literal("manual")
}).strict().refine(input => input.issueLeadDays >= input.dueLeadDays, "出账不能晚于约定应付时点") satisfies z.ZodType<RentalCycleTerms>;
const version = z.object({ operationId: cycleOperation, agreementId: cycleId, revision: z.number().int().min(1).max(2147483647), planHash: cycleHash }).strict();
const renewal = version.omit({operationId:true}).extend({ newEndAt: z.string().datetime({offset:true})
  .refine(value=>Number.isFinite(Date.parse(value))).transform(value=>new Date(value).toISOString()) });
const instant=z.string().datetime({offset:true}).refine(value=>Number.isFinite(Date.parse(value)));
const bills=z.object({dueFrom:instant.optional(),dueBefore:instant.optional(),agreementId:cycleId.optional(),locationId:cycleId.optional(),
  collection:z.enum(["unknown","unpaid","partial","settled","excess"]).optional(),overdue:z.boolean().optional(),
  after:z.object({dueAt:instant,billId:cycleId}).strict().optional()}).strict();
function validRange(query:{dueFrom?:string;dueBefore?:string}) {
  return !query.dueFrom || !query.dueBefore || Date.parse(query.dueFrom)<Date.parse(query.dueBefore);
}
export const cycleInputs = {
  terms,
  bills:bills.refine(validRange),
  staffBills:bills.extend({customerId:cycleId.optional()}).refine(validRange),
  enterpriseBills:bills.omit({agreementId:true,locationId:true}).extend({corporateCustomerId:cycleId,orderId:cycleId.optional()}).refine(validRange),
  draft: z.object({ operationId: cycleOperation, terms, planHash: cycleHash }).strict(),
  withdraw: version.extend({ reason: z.string().trim().min(1).max(500) }),
  terminationQuery: version.omit({operationId:true}),
  terminationNotice: version.extend({requestedReturnAt:instant.transform(value=>new Date(value).toISOString()),
    reason:z.string().trim().min(1).max(500),acceptTerms:z.literal(true)}),
  terminationWithdraw: version.extend({noticeRevision:z.number().int().min(3),reason:z.string().trim().min(1).max(500)}),
  terminationRecord: version.extend({noticeRevision:z.number().int().min(3),sourceHash:cycleHash,
    confirmContractReview:z.literal(true),acknowledgeOutstanding:z.literal(true)}),
  confirm: version.extend({ acceptTerms: z.literal(true), acceptWholePeriod: z.literal(true).optional(),
    acceptEnterprisePayer:z.literal(true).optional() }),
  renewal,
  rescheduleQuery:version.omit({operationId:true}).extend({quoteId:cycleId}),
  reschedulePrepare:version.extend({quoteId:cycleId,sourceHash:cycleHash,reason:z.string().trim().min(1).max(500),operatorConfirmed:z.literal(true)}),
  reschedule:version.extend({proposalId:cycleRescheduleProposal,sourceHash:cycleHash,acceptTerms:z.literal(true),
    acceptWholePeriod:z.literal(true).optional(),acceptEnterprisePayer:z.literal(true).optional()}),
  renew: renewal.extend({operationId:cycleOperation,previewHash:cycleHash,acceptTerms:z.literal(true),acceptWholePeriod:z.literal(true).optional()}),
  issue: version.extend({ sequence: z.number().int().min(1).max(366) }),
  correct: version.extend({changeId:cycleId,sourceHash:cycleHash,confirmed:z.literal(true)}),
  contact: version.extend({billId:cycleId,reminderId:cycleHash,channel:z.enum(["phone","in_person"]),
    outcome:z.enum(["reached","unanswered","disputed"])}).refine(c=>c.channel!=="in_person" || c.outcome!=="unanswered"),
  allocate: version.extend({ billId: cycleId, sourceId: cycleId, sourceHash: cycleHash,
    amount: z.number().positive().max(9999999999.99).multipleOf(0.01) }),
  list: z.object({ page: z.number().int().min(1).max(100000).optional(), pageSize: z.number().int().min(1).max(100).optional(),
    locationId: cycleId.optional(), status: z.enum(["draft", "withdrawn", "active"]).optional() }).strict()
};
export function readCycleInput<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw new BadRequestException("周期协议输入、折算约定或原操作标识不完整");
  return result.data;
}
