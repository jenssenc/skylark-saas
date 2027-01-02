/** 按同一原损失、合同分款、实赔和追回计算本次可核减上限。核减仍须原费用裁定人确认，
 * 既不从保险核定额推算到账，也不修改原收款、押金和合作账。 */
import { requestFingerprint as hash } from "@rental-os/platform-contracts/request-fingerprint";
import type { ClaimReductionReview, InsuranceClaimDetail, InsuranceClaimFundLine,
  InsuranceClaimFundSources } from "./insurance-claim";
import type { ClaimOrigin, InspectionClaimItem } from "./inspection-claims";
import { sumMoney } from "./money";

const lossId = (source: ClaimOrigin) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const verified = (line: InsuranceClaimFundLine) => line.verified && !line.gaps.length && line.unassignedAmount === 0
  && line.unrelatedAmount !== null && line.instrument === "insurance" && line.beneficiary === "tenant";

type Review = {
  tenantId: string; orderStatus: string; detail: InsuranceClaimDetail; sources: InsuranceClaimFundSources;
  items: readonly InspectionClaimItem[]; history: ClaimReductionReview["history"]; unavailable: string | null;
};

/** 原交易只归一个外部申请。重开、重新分款或检查换版都不能让已消费的份额再次可用。
 * 若重新分配使旧核减超出新份额，或迟到追回使其无据，保留原历史并交回原案复核。 */
export function claimReductionReview({ tenantId, orderStatus, detail, sources, items, history, unavailable }: Review): ClaimReductionReview {
  const options: ClaimReductionReview["options"] = [];
  const result = (blocked: string | null): ClaimReductionReview => {
    const allowed = blocked ? [] : options;
    return { history, options: allowed, blocked,
      sourceVersion: hash([detail.sourceVersion, sources.sourceVersion, orderStatus, history, allowed, blocked]) };
  };
  if (unavailable) return result(unavailable);
  if (orderStatus !== "settling" && orderStatus !== "completed") return result("当前原单尚未进入可复核的结算阶段");
  if (detail.pending || !detail.policy || !detail.incidentAt) return result("原申请、保单或事故时点仍待核对");
  if (!sources.reconciliationScope?.complete || sources.correctionRequired || !sources.allocations)
    return result("同案原资金或分款尚未核清");
  const byLoss = new Map(items.map(item => [lossId(item), item]));
  const transactions = new Map(detail.payments.map(payment => [payment.transactionId, payment]));
  const accounted = new Set<ClaimReductionReview["history"][number]>();
  const payments = sources.allocations.filter(line => line.instrument === "insurance" && line.beneficiary === "tenant"
    && line.direction === "payment");
  for (const line of payments) {
    const ref = line.reference;
    if (ref.kind !== "insurance_transaction" || ref.insuranceId !== detail.insuranceId || !verified(line)) continue;
    const payment = transactions.get(ref.transactionId);
    if (!payment || !payment.verifiedAt || payment.conflict || payment.recipientId !== tenantId || payment.beneficiary !== "tenant"
      || payment.direction !== "payment" || payment.transactionVersion !== ref.version || payment.amount !== line.amount
      || payment.currency !== line.currency || line.currency !== detail.policy.currency) continue;
    const recoveries = sources.allocations.filter(row => row.direction === "recovery" && row.original?.kind === "insurance_transaction"
      && row.original.transactionId === ref.transactionId && row.original.insuranceId === ref.insuranceId);
    const claims = detail.payments.filter(row => row.direction === "recovery" && row.originalTransactionId === ref.transactionId);
    if (recoveries.length !== claims.length || recoveries.some(row => !verified(row) || row.currency !== line.currency
      || row.original?.version !== ref.version || row.reference.kind !== "insurance_transaction"
      || row.reference.insuranceId !== detail.insuranceId || row.allocations.some(a => !a.purpose || !a.contractReference))) continue;
    for (const allocation of line.allocations) {
      if (allocation.basis !== "recorded_reference" || allocation.purpose !== "same_loss"
        || !allocation.contractReference || !allocation.linkRevision) continue;
      const source = allocation.source, id = lossId(source), item = byLoss.get(id);
      if (!item || item.caseId !== detail.caseId || item.revision !== allocation.inspectionRevision
        || item.review !== "approved" || item.liability !== "customer" || item.chargeNet === null || item.approved !== item.chargeNet
        || item.gaps.some(gap => gap !== "incident_unverified") || !detail.losses.some(loss => lossId(loss.source) === id)) continue;
      const taken = history.filter(row => row.transactionId === ref.transactionId && lossId(row.source) === id);
      if (taken.some(row => row.contractReference !== allocation.contractReference || row.currency !== line.currency))
        return result("原核减与当前合同分款不一致，请沿原案复核");
      const recovered = recoveries.flatMap(row => row.allocations.filter(a => lossId(a.source) === id && a.purpose === "same_loss"));
      const remaining = sumMoney([allocation.amount, ...recovered.map(row => -row.amount), ...taken.map(row => -row.amount)]);
      if (remaining < 0) return result("实赔追回或重新分款后已核减额超过可用原款，请复核原裁定");
      taken.forEach(row => accounted.add(row));
      const maximum = Math.min(remaining, item.chargeNet);
      if (maximum > 0) options.push({ source, inspectionRevision: item.revision, transactionId: ref.transactionId,
        transactionVersion: ref.version, currency: line.currency, contractReference: allocation.contractReference,
        currentCharge: item.chargeNet, maximum });
    }
  }
  if (accounted.size !== history.length) return result("先前核减与当前实赔或分款修订待核，请按原交易复核");
  return result(options.length ? null : "暂无可核减的同损失实赔，请核实租赁商到账、追回及合同分款");
}
