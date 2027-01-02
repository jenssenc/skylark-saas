/** 退款和追回只沿同版对应原款核对损失用途，不在界面分摊余额或累计可退额。 */
import { insuranceCompareTime, type InsuranceClaimFundLine } from "@rental-os/rental-core";

type Reference = InsuranceClaimFundLine["reference"];
type Portion = InsuranceClaimFundLine["allocations"][number];

export function sameClaimFundReference(left: Reference, right: Reference) {
  if (left.kind !== right.kind || left.version !== right.version) return false;
  return left.kind === "customer_funding_event"
    ? right.kind === left.kind && left.eventId === right.eventId
    : right.kind === left.kind && left.insuranceId === right.insuranceId && left.transactionId === right.transactionId;
}

export function claimFundReturnSource(line: InsuranceClaimFundLine, lines: InsuranceClaimFundLine[]) {
  if (!line.original || line.direction !== "refund" && line.direction !== "recovery"
    || line.gaps.includes("original_fund_allocation_unverified")) return null;
  const reference = line.original;
  const matches = lines.filter(row => sameClaimFundReference(row.reference, reference));
  if (matches.length !== 1) return null;
  const original = matches[0];
  try {
    if (!original.verified || original.gaps.length || original.unassignedAmount !== 0 || original.unrelatedAmount === null
      || original.currency !== line.currency || original.instrument !== line.instrument
      || !(insuranceCompareTime(original.occurredAt, line.occurredAt) <= 0)
      || (line.direction === "recovery" ? original.direction !== "payment" || original.beneficiary !== line.beneficiary
        : original.direction !== (line.instrument === "deposit" ? "capture" : "receipt"))) return null;
  } catch { return null; }
  return original;
}

export function claimFundReturnAllows(original: InsuranceClaimFundLine, source: Portion["source"],
  inspectionRevision: number, purpose: Portion["purpose"]) {
  return original.allocations.some(row => row.source.inspectionId === source.inspectionId
    && row.source.exceptionIndex === source.exceptionIndex && row.inspectionRevision === inspectionRevision
    && row.purpose === purpose && row.amount > 0);
}
