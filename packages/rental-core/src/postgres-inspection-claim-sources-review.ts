/** 案件只核对原检查逐项裁定、免赔快照、回应和订单冲销行。保持原登记顺序，不重新裁费。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import type { ClaimGap, InspectionClaimItem } from "./inspection-claims";
import { inspectionResponseRounds } from "./inspection-customer-response";
import { roundMoney, sumMoney } from "./money";

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const amount = z.number().finite().nonnegative();
const text = z.string().min(1);
const exactMoney = (value: number) => roundMoney(value) === value && Number.isSafeInteger(Math.round(value * 100));
export const responseFields = z.object({ decision: z.enum(["confirmed", "disputed"]), respondedAt: instant, reason: text });
export const adjustmentFields = z.object({ adjustedAt: instant, reason: text, fromAmount: amount, toAmount: amount,
  paymentReview: z.object({ responseCount: z.number().int().nonnegative().safe(),
    receiptKey: z.string().regex(/^[a-f0-9]{64}$/) }).strict().nullish() });
export const exceptionFields = z.object({
  id: assetProfileId.nullish(), code: text, description: text, allocationId: assetProfileId.nullish(),
  suggestedChargeAmount: amount.nullish(), assessedDamageAmount: amount.nullish(), approvedChargeAmount: amount.nullish(),
  reviewStatus: z.enum(["pending", "approved", "rejected"]), reviewReason: z.string().nullish(), reviewedAt: instant.nullish(),
  liability: z.enum(["customer", "normal_wear", "lessor", "third_party", "undetermined"]).nullish(),
  incidentAt: z.string().nullish(), incidentBasis: z.string().nullish(),
  waiverDecision: z.enum(["covered", "excluded"]).nullish(), waiverOccurrenceId: text.nullish(),
  waiverServiceId: text.nullish(), waiverTermsVersion: text.nullish(), waiverCustomerChargeCeiling: amount.nullish(),
  customerResponseStatus: z.enum(["not_required", "pending", "confirmed", "disputed"]).nullish(),
  customerResponseReason: z.string().nullish(), customerRespondedAt: instant.nullish()
});
export const claimException = exceptionFields.extend({
  customerResponseHistory: z.array(responseFields), adjustmentHistory: z.array(adjustmentFields)
});
export const chargeFields = z.object({ code: text, type: text, amount: z.number().finite(), sourceVersion: text.nullish() });
export const protectionFields = z.object({
  serviceType: z.enum(["damage_waiver", "insurance"]), serviceLocationId: text.nullish(),
  insuranceProviderStatus: z.string().nullish(), insuredDisplayable: z.boolean().nullish(),
  occurrenceId: text.nullish(), serviceId: text.nullish(), termsVersion: text.nullish(), workspaceId: text.nullish(),
  serviceVersion: text.nullish(), quantity: z.number().int().nullish(), applicableItemGroupIds: z.array(text).nullish(),
  scheduledStartAt: z.string().nullish(), scheduledEndAt: z.string().nullish(),
  coverageLimit: amount.nullish(), deductible: amount.nullish()
});
type Exception = z.infer<typeof claimException>;
type Charge = z.infer<typeof chargeFields>;
export type FrozenProtection = z.infer<typeof protectionFields>;

/** 仅核金额凭据。调用方先核检查、裁定依据和当前读权，账期读取不需要案件材料或复核说明。 */
export const inspectionChargeBasis = exceptionFields.pick({ reviewStatus: true, liability: true, waiverDecision: true,
  approvedChargeAmount: true, assessedDamageAmount: true }).extend({
  adjustmentHistory: z.array(adjustmentFields.pick({ fromAmount: true, toAmount: true }))
});
export function inspectionChargeNet(entry: z.infer<typeof inspectionChargeBasis>, code: string, lines: Charge[], rule: string) {
  const { approvedChargeAmount: approved, adjustmentHistory: adjustments } = entry;
  if (entry.reviewStatus === "pending" || approved == null) return null;
  const original = adjustments[0]?.fromAmount ?? approved;
  if (entry.reviewStatus === "rejected" && (original !== 0 || adjustments.length)
    || original > 0 && entry.liability !== "customer" || !exactMoney(original)) return null;
  if (entry.waiverDecision !== "covered" && entry.assessedDamageAmount != null
    && roundMoney(entry.assessedDamageAmount) !== original) return null;
  let cursor = 0;
  const matches = (expectedCode: string, expectedAmount: number) => {
    const line = lines[cursor++];
    return line?.code === expectedCode && line.type === "damage" && line.sourceVersion === rule && line.amount === expectedAmount;
  };
  if (original > 0 && !matches(code, original)) return null;
  let previous = original;
  for (const [index, adjustment] of adjustments.entries()) {
    const { fromAmount, toAmount } = adjustment;
    if (fromAmount !== previous || fromAmount <= 0 || fromAmount === toAmount || !exactMoney(toAmount)) return null;
    const prefix = `${code}:adjustment:${index + 1}`;
    if (!matches(`${prefix}:reversal`, -fromAmount) || toAmount > 0 && !matches(`${prefix}:replacement`, toAmount)) return null;
    previous = toAmount;
  }
  if (previous !== approved || lines.length !== cursor) return null;
  // 只有原裁定明确为零或完整冲回时，空余金额才有零值依据。
  const net = sumMoney(lines.map(line => line.amount));
  return net === approved ? net : null;
}

/** 只以本轮实际回应核当前状态，历史确认不替代核减后的客户选择。 */
function consistentResponses(entry: Exception, discoveredAt: string) {
  const { customerResponseHistory: responses, customerResponseStatus: status, adjustmentHistory: adjustments } = entry;
  const current = entry.approvedChargeAmount;
  const since = Date.parse(entry.reviewedAt ?? discoveredAt);
  if (since < Date.parse(discoveredAt)) return false;
  if (entry.reviewStatus !== "approved" && (responses.length || adjustments.length)) return false;
  const rounds = inspectionResponseRounds(responses, adjustments, current ?? 0, since);
  if (!rounds) return false;
  const { last } = rounds;
  if (last) return status === last.decision && entry.customerRespondedAt === last.respondedAt
    && entry.customerResponseReason === last.reason;
  if (entry.customerRespondedAt || entry.customerResponseReason) return false;
  if (entry.reviewStatus === "pending") return status == null && !adjustments.length;
  if (current == null) return false;
  return current > 0 ? status === "pending" : status === "not_required";
}

function matchesWaiver(entry: Exception, services: FrozenProtection[], workspaceId: string, at: string | null, groupId: string | null) {
  const { waiverDecision: decision, waiverCustomerChargeCeiling: ceiling, assessedDamageAmount: assessed } = entry;
  const original = entry.adjustmentHistory[0]?.fromAmount ?? entry.approvedChargeAmount;
  if (decision !== "covered") {
    if (entry.waiverOccurrenceId || entry.waiverServiceId || entry.waiverTermsVersion || ceiling != null) return false;
    if (!decision) return !services.length || entry.reviewStatus !== "approved" || (assessed ?? original) === 0;
    // 原办理对排除结论不写入选中发生项；保留原结论，不能任挑一个条款替它补号。
    return !!at && services.some(service => service.workspaceId === workspaceId && service.termsVersion);
  }
  if (!at || !entry.waiverOccurrenceId || !entry.waiverServiceId || !entry.waiverTermsVersion
    || ceiling == null || ceiling !== original || assessed == null || ceiling > roundMoney(assessed)
    || entry.adjustmentHistory.some(row => row.toAmount > ceiling)) return false;
  const matching = services.filter(service => service.occurrenceId === entry.waiverOccurrenceId);
  const service = matching[0];
  if (matching.length !== 1 || service.workspaceId !== workspaceId || service.serviceId !== entry.waiverServiceId
    || service.termsVersion !== entry.waiverTermsVersion || !service.serviceVersion || !service.applicableItemGroupIds
    || service.quantity == null || service.quantity <= 0 || service.coverageLimit == null) return false;
  const start = instant.safeParse(service.scheduledStartAt).data;
  const end = instant.safeParse(service.scheduledEndAt).data;
  return !!start && !!end && Date.parse(start) <= Date.parse(at) && Date.parse(end) >= Date.parse(at)
    && (!service.applicableItemGroupIds.length || !!groupId && service.applicableItemGroupIds.includes(groupId));
}

export function claimReviews(order: { id: string; workspaceId: string; ruleVersion: string; charges: Charge[]; waivers: FrozenProtection[] }) {
  const byCode = new Map<string, Charge[]>();
  for (const line of order.charges) {
    const code = line.code.split(":adjustment:")[0];
    const rows = byCode.get(code) ?? [];
    rows.push(line);
    byCode.set(code, rows);
  }
  return (entry: Exception, inspectionId: string, index: number, discoveredAt: string, earliest: string | null,
    itemGroupId: string | null, gaps: Set<ClaimGap>) => {
    const code = `damage:${order.id}:${inspectionId}:${index}`;
    const lines = byCode.get(code) ?? [];
    const chargeNet = entry.reviewReason?.trim() && entry.reviewedAt ? inspectionChargeNet(entry, code, lines, order.ruleVersion) : null;
    if (chargeNet === null) gaps.add("charge_unverified");
    const incidentAt = instant.safeParse(entry.incidentAt).data ?? null;
    if (!incidentAt || !entry.incidentBasis?.trim()) gaps.add("incident_unverified");
    if (incidentAt && (Date.parse(incidentAt) > Date.parse(discoveredAt)
      || earliest && Date.parse(incidentAt) < Date.parse(earliest))) gaps.add("incident_conflict");
    const verifiedAt = gaps.has("incident_unverified") || gaps.has("incident_conflict") ? null : incidentAt;
    if (!matchesWaiver(entry, order.waivers, order.workspaceId, verifiedAt, itemGroupId)) gaps.add("waiver_unverified");
    const consistent = consistentResponses(entry, discoveredAt);
    if (!consistent) gaps.add("response_unverified");
    return {
      review: entry.reviewStatus, liability: entry.liability ?? null, reviewedAt: entry.reviewedAt ?? null,
      reviewReason: entry.reviewReason ?? null, incidentAt, incidentBasis: entry.incidentBasis ?? null,
      proposed: entry.suggestedChargeAmount ?? null, assessed: entry.assessedDamageAmount ?? null,
      approved: entry.approvedChargeAmount ?? null, chargeNet, charges: lines.map(({ code, amount }) => ({ code, amount })),
      waiver: entry.waiverDecision ? { decision: entry.waiverDecision, occurrenceId: entry.waiverOccurrenceId ?? null,
        termsVersion: entry.waiverTermsVersion ?? null, customerCeiling: entry.waiverCustomerChargeCeiling ?? null } : null,
      response: consistent ? entry.customerResponseStatus ?? null : null,
      responses: entry.customerResponseHistory, adjustments: entry.adjustmentHistory.map(({ fromAmount, toAmount, reason, adjustedAt }) =>
        ({ fromAmount, toAmount, reason, adjustedAt }))
    };
  };
}
