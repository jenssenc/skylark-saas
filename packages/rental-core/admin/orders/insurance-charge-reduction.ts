/** 核减只接受原案件本次列出的合同份额。持久化原号及核对摘要，不能从本机记录重建费用命令。 */
import { claimChargeReduction, claimReductionResult, claimReductionReviewSchema, type ClaimChargeReduction,
  type ClaimReductionResult, type ClaimReductionReview, type InsuranceClaimDetail } from "@rental-os/rental-core";
import { sumMoney } from "@rental-os/rental-core/money";
import { returnOperationHash } from "./return-operation-reference";

export type ReductionOption = ClaimReductionReview["options"][number];
export type ReductionReference = { action: "reduce_charge"; operationId: string; insuranceId: string;
  targetHash: string; changeHash: string };
export type AppliedReduction = Extract<ClaimReductionResult, { status: "committed" }> & { referenceCleanupPending?: true };

const loss = (row: Pick<ReductionOption, "source" | "transactionId">) =>
  [row.source.inspectionId, row.source.exceptionIndex, row.transactionId];
export function verifiedReductionView(view: InsuranceClaimDetail, currency: string | undefined) {
  const review = view.reconciliation?.sources?.chargeReductions;
  if (!review || !claimReductionReviewSchema.safeParse(review).success
    || review.history.some(row => row.insuranceId !== view.insuranceId || row.caseId !== view.caseId || row.orderId !== view.orderId)
    || new Set(review.options.map(row => JSON.stringify(loss(row)))).size !== review.options.length
    || review.options.some(row => !currency || row.currency !== currency || !view.payments.some(payment =>
      payment.transactionId === row.transactionId && payment.transactionVersion === row.transactionVersion && !payment.conflict
      && payment.verifiedAt !== null && payment.direction === "payment" && payment.beneficiary === "tenant"
      && payment.currency === row.currency && payment.amount >= row.maximum))) return;
  return review;
}

export function matchingReduction(view: InsuranceClaimDetail, input: ClaimChargeReduction, currency: string | undefined) {
  const review = verifiedReductionView(view, currency);
  if (!review || review.blocked || view.pending || !claimChargeReduction.safeParse(input).success
    || input.sourceVersion !== review.sourceVersion || input.expectedRevision !== view.revision || input.caseRevision !== view.caseRevision) return;
  return review.options.find(row => row.transactionId === input.transactionId && row.transactionVersion === input.transactionVersion
    && row.source.inspectionId === input.source.inspectionId && row.source.exceptionIndex === input.source.exceptionIndex
    && row.inspectionRevision === input.inspectionRevision && row.contractReference === input.contractReference
    && row.currency === input.currency && input.amount <= row.maximum);
}

export async function reductionReference(view: InsuranceClaimDetail, input: ClaimChargeReduction, option: ReductionOption): Promise<ReductionReference> {
  const targetHash = await returnOperationHash([view.orderId, view.caseId, view.insuranceId, input.operationId, ...loss(input)]);
  const changeHash = await returnOperationHash([targetHash, input.inspectionRevision + 1, option.currentCharge,
    sumMoney([option.currentCharge, -input.amount]), input.amount, input.currency]);
  return { action: "reduce_charge", insuranceId: view.insuranceId, operationId: input.operationId, targetHash, changeHash };
}

/** 拒绝不产生费用修订。只有已提交且原件、修订及逐分金额都一致，才可解除本机的待核引用。 */
export async function checkedReduction(value: unknown, orderId: string, caseId: string,
  reference: ReductionReference | Pick<ReductionReference, "insuranceId" | "operationId">) {
  const result = claimReductionResult.safeParse(value).data;
  if (!result || result.orderId !== orderId || result.caseId !== caseId || result.insuranceId !== reference.insuranceId
    || result.operationId !== reference.operationId) return;
  if ("targetHash" in reference) {
    const targetHash = await returnOperationHash([orderId, caseId, result.insuranceId, result.operationId, ...loss(result)]);
    if (targetHash !== reference.targetHash || result.status === "committed" && reference.changeHash !== await returnOperationHash([
      targetHash, result.inspectionRevision, result.fromAmount, result.toAmount, result.amount, result.currency])) return;
  }
  return result;
}
