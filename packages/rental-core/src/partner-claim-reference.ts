/** 争议解除只关联原检查和已冻结扣项。责任确认保留双方依据，金额不写入客户账或付款账。 */
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { acquisitionMoney } from "./asset-acquisitions";
import { claimOrigin } from "./inspection-claims";
import type { PartnerCommand, PartnerSettlementLine } from "./partner-assets";
import { sumMoney } from "./money";

const text = (max: number) => z.string().trim().min(1).max(max);
const revision = z.number().int().min(1).max(2_000_000_000);
export const partnerClaimReference = z.object({
  orderId: assetProfileId, caseId: assetProfileId, source: claimOrigin,
  caseRevision: revision, inspectionRevision: revision, termsRevision: revision,
  sourceVersion: z.string().regex(/^[a-f0-9]{64}$/u),
  allocationId: assetProfileId, quantity: z.number().int().positive().max(10_000_000),
  incidentAt: z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
  deduction: z.object({ sourceId: assetProfileId, key: text(2000), revision: text(191) }).strict(),
  amount: acquisitionMoney, counterpartyConfirmation: text(1000)
}).strict();
export type PartnerClaimReference = z.infer<typeof partnerClaimReference>;
export const partnerClaimReferences = z.array(partnerClaimReference).max(50).refine(rows =>
  new Set(rows.map(row => JSON.stringify([row.orderId, row.caseId, row.source.inspectionId,
    row.source.exceptionIndex, row.deduction.sourceId, row.deduction.key]))).size === rows.length);

export const partnerLossKey = (reference: Pick<PartnerClaimReference, "orderId" | "caseId" | "source">) =>
  JSON.stringify([reference.orderId, reference.caseId, reference.source.inspectionId, reference.source.exceptionIndex]);
export const partnerDeductionKey = (source: PartnerClaimReference["deduction"]) =>
  JSON.stringify([source.sourceId, source.key, source.revision]);
/** 案件改挂或成本改版不产生另一份原损失、费用份额或服务月份。 */
export const partnerOriginalLossKey = (reference: Pick<PartnerClaimReference, "orderId" | "source">) =>
  JSON.stringify([reference.orderId, reference.source.inspectionId, reference.source.exceptionIndex]);
export const partnerClaimCostKey = (target: PartnerSettlementLine["target"], sourceId: string) =>
  JSON.stringify([target.kind, target.id, sourceId]);
export const partnerClaimPeriodKey = (target: PartnerSettlementLine["target"], month: string,
  source: Pick<PartnerClaimReference["deduction"], "sourceId" | "key">) =>
  JSON.stringify([target.kind, target.id, source.sourceId, source.key, month]);

/** 省略引用沿用该行上次明确关联，空数组明确清除。旧版客户端解除争议仍保留原责任链。 */
export function partnerClaimResolutions<T extends { input: PartnerCommand }>(timeline: readonly T[]) {
  const current = new Map<string, readonly PartnerClaimReference[]>();
  const resolutions: Array<{ event: T; lineId: string; references: readonly PartnerClaimReference[] }> = [];
  for (const event of timeline) {
    if (event.input.action !== "resolve") continue;
    const { lineId, claimReferences } = event.input;
    const references = claimReferences ?? current.get(lineId) ?? [];
    current.set(lineId, references);
    resolutions.push({ event, lineId, references });
  }
  return resolutions;
}

/** 写入和原事件回读共用冻结扣项校验。合作责任金额只是原核损的明确关联，不增加结算或资金。 */
export function partnerClaimLineValid(line: PartnerSettlementLine, references: readonly PartnerClaimReference[]) {
  const amounts = new Map<string, number>();
  for (const reference of references) {
    const key = partnerDeductionKey(reference.deduction);
    const sources = line.sources.filter(source => source.kind === "work_order" && partnerDeductionKey(source) === key);
    if (sources.length !== 1 || sources[0].amount < 0 || reference.quantity > line.quantity
      || Date.parse(reference.incidentAt) > Date.parse(sources[0].recordedAt)) return false;
    const amount = sumMoney([amounts.get(key) ?? 0, reference.amount]);
    if (amount > sources[0].amount) return false;
    amounts.set(key, amount);
  }
  return true;
}
