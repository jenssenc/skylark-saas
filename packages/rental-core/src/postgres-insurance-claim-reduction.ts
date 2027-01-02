/** 理赔的合同核减只经原费用服务写入。原检查保留核减顺序和收据引用，合同依据、
 * 原交易与人工决定保存在原操作收据，绝不把核款资料投到本人费用或代办退款。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { claimChargeReduction, claimReductionResult, type ClaimChargeReduction, type ClaimReductionReview,
  type ClaimReductionResult, type InsuranceClaimDetail, type InsuranceClaimFundSources } from "./insurance-claim";
import { claimReductionReview } from "./insurance-claim-reduction";
import { claimKey, type ClaimIdentity } from "./postgres-insurance-claims";
import type { inspectionClaimBook } from "./postgres-inspection-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Tx = Prisma.TransactionClient;
type Book = Awaited<ReturnType<typeof inspectionClaimBook>>;
export type ClaimChargeWriter = { core: Pick<RentalApplication["primary"]["core"], "adjustInspectionExceptionCharge">;
  failureEvents: RentalApplication["failureEvents"] };
export const reductionAction = "rental.insurance.claim.charge-reduction";
export const reductionRequest = (scope: ClaimIdentity, userId: string, input: ClaimChargeReduction) => ({ scope, userId, input });
const targetOf = ({ orderId, caseId, insuranceId }: ClaimIdentity, input: ClaimChargeReduction) => ({ orderId, caseId, insuranceId,
  source: input.source, operationId: input.operationId, transactionId: input.transactionId });
const stored = z.object({ userId: assetProfileId, input: claimChargeReduction, receipt: claimReductionResult,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type ReductionStored = z.infer<typeof stored>;
const inconsistent = () => new ConflictException("原费用核减、实赔收据或检查修订无法核对，请保留原操作号");
const store = (scope: ClaimIdentity, userId: string, input: ClaimChargeReduction, receipt: ClaimReductionResult): ReductionStored =>
  ({ userId, input, receipt, fingerprint: hash([scope, userId, input, receipt]) });
export const refusedReduction = (scope: ClaimIdentity, userId: string, input: ClaimChargeReduction, message: string) =>
  store(scope, userId, input, { ...targetOf(scope, input), status: "rejected", message });

type Saved = { orderId: string | null; status?: string; response: unknown; requestHash: string };
function original(scope: ClaimIdentity, saved: Saved, key: string) {
  const entry = stored.safeParse(saved.response).data;
  if (!entry || saved.status !== "succeeded" || saved.orderId !== scope.orderId) throw inconsistent();
  const { input, userId, receipt } = entry;
  if (claimKey(userId, input.operationId) !== key || hash(reductionRequest(scope, userId, input)) !== saved.requestHash
    || entry.fingerprint !== hash([scope, userId, input, receipt]) || receipt.orderId !== scope.orderId
    || receipt.caseId !== scope.caseId || receipt.insuranceId !== scope.insuranceId || receipt.operationId !== input.operationId
    || receipt.transactionId !== input.transactionId || hash(receipt.source) !== hash(input.source)) throw inconsistent();
  if (receipt.status === "committed" && (receipt.inspectionRevision !== input.inspectionRevision + 1
    || receipt.currency !== input.currency || receipt.amount !== input.amount
    || sumMoney([receipt.fromAmount, -receipt.toAmount]) !== input.amount)) throw inconsistent();
  return entry;
}

const paymentReview = z.object({ responseCount: z.number().int().nonnegative().safe(), receiptKey: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
type Marker = { inspectionId: string; exceptionIndex: number; sequence: number; mark: unknown };
function linked(book: Book, receipt: Extract<ClaimReductionResult, { status: "committed" }>, marker: Marker, key: string) {
  const { inspectionId, exceptionIndex } = receipt.source;
  const item = book.bySource.get(JSON.stringify([inspectionId, exceptionIndex]));
  const adjustment = item?.adjustments[receipt.sequence - 1], proof = paymentReview.safeParse(marker.mark).data;
  if (marker.inspectionId !== inspectionId || marker.exceptionIndex !== exceptionIndex || marker.sequence !== receipt.sequence
    || !item || item.caseId !== receipt.caseId || item.revision < receipt.inspectionRevision || !adjustment
    || adjustment.adjustedAt !== receipt.recordedAt || adjustment.fromAmount !== receipt.fromAmount
    || adjustment.toAmount !== receipt.toAmount || !proof || proof.receiptKey !== key || proof.responseCount > item.responses.length)
    throw inconsistent();
}

/** 查询本人单个原号不依赖现行保单、目前余额或其他核减的状态。 */
export async function readReduction(tx: Tx, scope: ClaimIdentity, userId: string, operationId: string, book: Book, saved: Saved) {
  const key = claimKey(userId, operationId), entry = original(scope, saved, key);
  const { receipt } = entry;
  if (entry.userId !== userId || receipt.operationId !== operationId) throw inconsistent();
  if (receipt.status === "committed") {
    const { inspectionId, exceptionIndex } = receipt.source;
    const row = await tx.rentalInspectionRecord.findFirst({ where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      orderId: scope.orderId, id: inspectionId }, select: { exceptions: true } });
    const exception = Array.isArray(row?.exceptions) ? row.exceptions[exceptionIndex] : undefined;
    const ref = z.object({ adjustmentHistory: z.array(z.object({ paymentReview: paymentReview.nullish() })) }).safeParse(exception).data;
    linked(book, receipt, { inspectionId, exceptionIndex, sequence: receipt.sequence,
      mark: ref?.adjustmentHistory[receipt.sequence - 1]?.paymentReview }, key);
  }
  return entry;
}

/** 逐项反查原操作。即使金额相同也不能用另一份保单或另一项损失的记录替代。 */
export async function reductionBasis(tx: Tx, scope: ClaimIdentity, book: Book, detail: InsuranceClaimDetail,
  sources: InsuranceClaimFundSources, unavailable: string | null) {
  const { tenantId, workspaceId, orderId, insuranceId, caseId } = scope;
  const group = book.groups.get(caseId);
  if (!group) throw inconsistent();
  const order = await tx.rentalOrder.findFirst({ where: { id: orderId, tenantId, workspaceId }, select: { status: true } });
  if (!order) throw inconsistent();
  const history: ClaimReductionReview["history"] = [];
  // 只取核减定位字段，普通复核没有 paymentReview。回查已提交的收据与检查必须双向一致。
  const markers = await tx.$queryRaw<Marker[]>(sql`
    SELECT i.id AS "inspectionId",(x.ordinality-1)::int AS "exceptionIndex",a.ordinality::int AS sequence,
      a.value->'paymentReview' AS mark FROM rental_inspection_records i
      CROSS JOIN LATERAL jsonb_array_elements(i.exceptions) WITH ORDINALITY x
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.value->'adjustmentHistory')='array'
        THEN x.value->'adjustmentHistory' END) WITH ORDINALITY a
      WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId} AND i."orderId"=${orderId}
        AND a.value ? 'paymentReview'`);
  const byKey = new Map<string, Marker>();
  for (const marker of markers) {
    if (book.bySource.get(JSON.stringify([marker.inspectionId, marker.exceptionIndex]))?.caseId !== caseId) continue;
    const proof = paymentReview.safeParse(marker.mark).data;
    if (!proof || byKey.has(proof.receiptKey)) throw inconsistent();
    byKey.set(proof.receiptKey, marker);
  }
  const rows = await tx.rentalOrderIdempotencyRecord.findMany({ where: { tenantId, workspaceId, orderId, action: reductionAction,
    AND: [{ response: { path: ["receipt", "caseId"], equals: caseId } },
      { response: { path: ["receipt", "status"], equals: "committed" } }] },
    select: { idempotencyKey: true, orderId: true, status: true, requestHash: true, response: true } });
  for (const saved of rows) {
    const record = stored.safeParse(saved.response).data;
    if (!record) throw inconsistent();
    const prior = { ...scope, insuranceId: record.receipt.insuranceId };
    const { receipt, input } = original(prior, saved, saved.idempotencyKey);
    if (receipt.status === "rejected") continue;
    const marker = byKey.get(saved.idempotencyKey);
    if (!marker) throw inconsistent();
    linked(book, receipt, marker, saved.idempotencyKey);
    byKey.delete(saved.idempotencyKey);
    if (receipt.insuranceId !== insuranceId) continue;
    const { operationId: ignored, ...summary } = receipt;
    history.push({ ...summary, contractReference: input.contractReference, reason: input.reason });
  }
  if (byKey.size) throw inconsistent();
  history.sort((a,b) => a.recordedAt.localeCompare(b.recordedAt) || a.source.inspectionId.localeCompare(b.source.inspectionId)
    || a.source.exceptionIndex - b.source.exceptionIndex || a.sequence - b.sequence);
  return claimReductionReview({ tenantId, orderStatus: String(order.status).toLowerCase(), items: group.items,
    detail, sources, history, unavailable });
}

// 仅从当前核款事务产生。普通申诉入口无法通过金额或请求参数打开已关单的裁定。
declare const reviewed: unique symbol;
export type ReviewedClaimCredit = { readonly [reviewed]: true; readonly orderId: string; readonly inspectionId: string;
  readonly exceptionIndex: number; readonly amount: number; readonly currency: string };

export async function applyClaimReduction(tx: Tx, writer: ClaimChargeWriter, scope: ClaimIdentity, userId: string,
  book: Book, detail: InsuranceClaimDetail, input: ClaimChargeReduction) {
  const review = detail.reconciliation?.sources?.chargeReductions;
  const { tenantId, workspaceId, orderId } = scope;
  const { inspectionId, exceptionIndex } = input.source;
  if (!review || review.sourceVersion !== input.sourceVersion || detail.revision !== input.expectedRevision
    || detail.caseRevision !== input.caseRevision) throw new ConflictException("案件、原费用或实赔分款已变化，请重新核对");
  if (review.blocked) throw new ConflictException(review.blocked);
  const eligible = review.options.find(option => option.transactionId === input.transactionId
    && option.transactionVersion === input.transactionVersion && option.currency === input.currency
    && option.inspectionRevision === input.inspectionRevision && option.contractReference === input.contractReference
    && option.source.inspectionId === inspectionId && option.source.exceptionIndex === exceptionIndex);
  if (!eligible || input.amount > eligible.maximum || input.currency !== book.view.currency)
    throw new ConflictException("本次核减超过合同同损失的可用净实赔或当前应付");
  const row = await tx.rentalInspectionRecord.findFirst({ where: { tenantId, workspaceId, orderId,
    id: inspectionId, revision: input.inspectionRevision }, select: { exceptions: true } });
  if (!row || !Array.isArray(row.exceptions)) throw inconsistent();
  const exceptions = structuredClone(row.exceptions) as Array<Record<string, unknown>>;
  const current = exceptions[exceptionIndex];
  if (!current || current.reviewStatus !== "approved" || current.liability !== "customer"
    || current.approvedChargeAmount !== eligible.currentCharge) throw inconsistent();
  const history = current.adjustmentHistory ?? [], replies = current.customerResponseHistory ?? [];
  if (!Array.isArray(history) || !Array.isArray(replies)) throw inconsistent();
  const sequence = history.length + 1, fromAmount = eligible.currentCharge, toAmount = sumMoney([fromAmount, -input.amount]);
  const reason = "已按合同及核实的赔偿款核减应付，实际退款另行办理。";
  const credit = { orderId, inspectionId, exceptionIndex, amount: input.amount, currency: input.currency } as ReviewedClaimCredit;
  const adjusted = await writer.core.adjustInspectionExceptionCharge(tenantId, orderId, inspectionId, exceptionIndex, fromAmount,
    typeof current.suggestedChargeAmount === "number" ? current.suggestedChargeAmount : undefined,
    toAmount, reason, userId, sequence, tx, current.waiverDecision === "covered" && typeof current.waiverCustomerChargeCeiling === "number"
      ? current.waiverCustomerChargeCeiling : undefined, credit);
  if (adjusted.approvedChargeAmount !== toAmount) throw inconsistent();
  const recordedAt = new Date().toISOString();
  history.push({ fromAmount, toAmount, adjustedAt: recordedAt, operator: userId, reason,
    paymentReview: { responseCount: replies.length, receiptKey: claimKey(userId, input.operationId) } });
  Object.assign(current, { approvedChargeAmount: toAmount, adjustmentHistory: history,
    customerResponseStatus: toAmount > 0 ? "pending" : "not_required" });
  delete current.customerResponseReason;
  delete current.customerRespondedBy;
  delete current.customerRespondedAt;
  const updated = await tx.rentalInspectionRecord.updateMany({ where: { id: inspectionId, tenantId, workspaceId, orderId,
    revision: input.inspectionRevision }, data: { exceptions: exceptions as Prisma.InputJsonValue, revision: { increment: 1 } } });
  if (updated.count !== 1) throw inconsistent();
  await writer.failureEvents?.inspection?.(tx, { tenantId, workspaceId }, inspectionId);
  return store(scope, userId, input, { ...targetOf(scope, input), status: "committed", amount: input.amount, currency: input.currency,
    inspectionRevision: input.inspectionRevision + 1, recordedAt, fromAmount, toAmount, sequence });
}
