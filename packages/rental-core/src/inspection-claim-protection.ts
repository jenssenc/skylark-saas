/** 从整单原裁定核对受益关系。按原发生项跨案件合计，重开和客户费用复核均不重置减免。
 * 只读原应收、原减免。赔付、押金、退款与实际支付各有自己的资金凭据。 */
import type { ClaimProtection, InspectionClaimItem } from "./inspection-claims";
import type { FrozenProtection } from "./postgres-inspection-claim-sources-review";
import { roundMoney } from "./money";
import { waiverBalance } from "./damage-waiver";

const exact = (amount: number | null | undefined): amount is number => amount != null && amount >= 0
  && roundMoney(amount) === amount && Number.isSafeInteger(Math.round(amount * 100));
const moment = (value?: string | null) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

function snapshot(service: FrozenProtection): ClaimProtection {
  const waiver = service.serviceType === "damage_waiver";
  const status = service.insuranceProviderStatus;
  const kind = waiver ? "damage_waiver" : !service.insuredDisplayable && (status === "reserved" || status === "simulated")
    ? status : "unverified";
  return { kind, serviceId: service.serviceId ?? null, occurrenceId: service.occurrenceId ?? null,
    serviceVersion: service.serviceVersion ?? null, termsVersion: service.termsVersion ?? null,
    startAt: moment(service.scheduledStartAt), endAt: moment(service.scheduledEndAt),
    limit: waiver && exact(service.coverageLimit) ? service.coverageLimit : null,
    deductible: waiver && exact(service.deductible) ? service.deductible : null,
    used: null, remaining: null, sources: [] };
}

export function connectClaimProtections(services: FrozenProtection[] | null, items: InspectionClaimItem[]): ClaimProtection[] | null {
  const covered = new Map<string, InspectionClaimItem[]>();
  const uncertain = (item: InspectionClaimItem) => {
    if (!item.gaps.includes("waiver_unverified")) item.gaps.push("waiver_unverified");
  };
  let missingOrigin = false;
  for (const item of items) {
    if (item.chargeNet != null && item.chargeNet > 0 && item.liability === "customer" && item.charges.length) {
      item.interests.push({ kind: "order_receivable", beneficiary: "lessor", amount: item.chargeNet, chargeCode: item.charges[0].code });
    }
    if (item.waiver?.decision !== "covered") continue;
    const id = item.waiver.occurrenceId;
    if (!id) { missingOrigin = true; uncertain(item); continue; }
    const linked = covered.get(id) ?? [];
    linked.push(item);
    covered.set(id, linked);
  }
  if (!services) return null;
  const counts = new Map<string, number>();
  for (const row of services) if (row.occurrenceId) counts.set(row.occurrenceId, (counts.get(row.occurrenceId) ?? 0) + 1);
  return services.map(service => {
    const result = snapshot(service), id = result.occurrenceId;
    if (result.kind !== "damage_waiver" || !id) return result;
    const linked = covered.get(id) ?? [];
    const { limit, startAt, endAt } = result;
    if (counts.get(id) !== 1 || !service.workspaceId || !service.serviceLocationId || !service.serviceVersion || !service.serviceId
      || !service.termsVersion || !service.applicableItemGroupIds || !service.quantity || service.quantity < 0
      || limit == null || !startAt || !endAt || startAt >= endAt || result.deductible != null && result.deductible > limit) {
      linked.forEach(uncertain);
      return result;
    }
    result.sources = linked.map(({ inspectionId, exceptionIndex }) => ({ inspectionId, exceptionIndex }));
    // 初核损失减首次承担上限才是本次减免。后续调低客户费用可能源于申诉，不能再占保障额度。
    const decisions: { assessed: number; ceiling: number }[] = [];
    for (const item of linked) {
      const ceiling = item.waiver?.customerCeiling;
      if (item.gaps.includes("waiver_unverified") || item.chargeNet == null || !exact(ceiling) || !exact(item.assessed)
        || item.assessed < ceiling || item.review !== "approved" || item.liability !== "customer") break;
      decisions.push({ assessed: item.assessed, ceiling });
    }
    const balance = waiverBalance(limit, decisions);
    if (missingOrigin || decisions.length !== linked.length || !balance) {
      linked.forEach(uncertain);
      return result;
    }
    result.used = balance.used;
    result.remaining = balance.remaining;
    linked.forEach((item, index) => item.interests.push({ kind: "liability_reduction", beneficiary: "customer",
      occurrenceId: id, amount: balance.reductions[index] }));
    return result;
  });
}
