import { ConflictException } from "@nestjs/common";
import type { RentalInspectionRecord, RentalOrderServiceOccurrence } from "./contracts";
import { roundMoney, sumMoney } from "./money";

const exact = (amount: unknown): amount is number => typeof amount === "number" && amount >= 0
  && roundMoney(amount) === amount && Number.isSafeInteger(Math.round(amount * 100));

/** 减免占用按初核损失和当时客户上限固定。申诉调低收费、案件重开都不产生新的减免。 */
export function waiverBalance(limit: number, decisions: readonly { assessed: number; ceiling: number }[]) {
  if (!exact(limit)) return null;
  let remaining = limit;
  const reductions: number[] = [];
  for (const { assessed, ceiling } of decisions) {
    if (!exact(assessed) || !exact(ceiling) || assessed < ceiling) return null;
    const amount = sumMoney([assessed, -ceiling]);
    if (amount > remaining) return null;
    remaining = sumMoney([remaining, -amount]);
    reductions.push(amount);
  }
  return { remaining, used: sumMoney([limit, -remaining]), reductions };
}

function remainingLimit(service: RentalOrderServiceOccurrence, history: RentalInspectionRecord[]) {
  const invalid = () => new ConflictException("原免赔发生项、累计减免或客户承担上限待核，不能自动裁定");
  if (!service.occurrenceId || !service.serviceId || !service.termsVersion?.trim() || !service.terms?.trim()
    || !service.serviceVersion || !Array.isArray(service.applicableItemGroupIds) || !exact(service.coverageLimit)
    || !service.scheduledStartAt || !service.scheduledEndAt || !Number.isInteger(service.quantity)
    || !exact(service.deductible ?? 0) || (service.deductible ?? 0) > service.coverageLimit) throw invalid();
  const decisions: { assessed: number; ceiling: number }[] = [];
  for (const record of history) for (const item of record.exceptions) {
    if (item.waiverDecision !== "covered") continue;
    if (!item.waiverOccurrenceId) throw invalid();
    if (item.waiverOccurrenceId !== service.occurrenceId) continue;
    const ceiling = item.waiverCustomerChargeCeiling, assessed = item.assessedDamageAmount;
    if (item.reviewStatus !== "approved" || item.liability !== "customer" || item.waiverServiceId !== service.serviceId
      || item.waiverTermsVersion !== service.termsVersion || !exact(assessed) || !exact(ceiling)
      || (item.adjustmentHistory?.[0]?.fromAmount ?? item.approvedChargeAmount) !== ceiling
      || !item.incidentBasis?.trim() || !item.incidentAt || !Number.isFinite(Date.parse(item.incidentAt))
      || Date.parse(item.incidentAt) < Date.parse(service.scheduledStartAt)
      || Date.parse(item.incidentAt) > Date.parse(service.scheduledEndAt)) throw invalid();
    decisions.push({ assessed, ceiling });
  }
  const balance = waiverBalance(service.coverageLimit, decisions);
  if (!balance) throw invalid();
  return balance.remaining;
}

/** 只解释订单冻结的免赔快照，不读取当前服务配置或拼接多份保障额度。 */
export function selectDamageWaiver(
  services: RentalOrderServiceOccurrence[], amount: number, occurredAt: number, itemGroupId: string | undefined,
  history: RentalInspectionRecord[]
) {
  if (!exact(amount)) throw new ConflictException("核损金额须精确到分");
  const ids = new Set<string>();
  const candidates = services.filter((service) => {
    if (service.occurrenceId && ids.has(service.occurrenceId)) throw new ConflictException("原免赔发生项重复，请先核实");
    if (service.occurrenceId) ids.add(service.occurrenceId);
    if (service.quantity !== undefined && service.quantity <= 0) return false;
    if (service.applicableItemGroupIds?.length && (!itemGroupId || !service.applicableItemGroupIds.includes(itemGroupId))) return false;
    const start = service.scheduledStartAt ? Date.parse(service.scheduledStartAt) : undefined;
    const end = service.scheduledEndAt ? Date.parse(service.scheduledEndAt) : undefined;
    if ((start !== undefined && !Number.isFinite(start)) || (end !== undefined && !Number.isFinite(end))
      || (start !== undefined && end !== undefined && start >= end)) {
      throw new ConflictException("免赔快照保障时段无效，须核对冻结条款后再裁定");
    }
    return (start === undefined || occurredAt >= start) && (end === undefined || occurredAt <= end);
  }).map((service) => {
    const deductible = service.deductible ?? 0;
    const remaining = remainingLimit(service, history);
    // 保留原单项免赔额和核损上限口径，再用同一发生项的累计余额限制本次减免。
    const eligible = Math.max(0, sumMoney([Math.min(amount, service.coverageLimit!), -deductible]));
    const customerAmount = sumMoney([amount, -Math.min(remaining, eligible)]);
    return { service, customerAmount };
  });
  // 保障上限大不代表客户承担少；免赔额也必须计入比较。相同结果稳定选同一发生项。
  return candidates.sort((a, b) => a.customerAmount - b.customerAmount
    || String(a.service.occurrenceId ?? a.service.serviceId ?? "").localeCompare(String(b.service.occurrenceId ?? b.service.serviceId ?? "")))[0];
}
