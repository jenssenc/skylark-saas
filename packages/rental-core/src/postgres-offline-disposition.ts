/** 在原订单锁内核对线下处置的来源余额和凭证唯一性。资金流水与审计不一致时不推测可退额度。 */
import { ConflictException } from "@nestjs/common";
import type { RentalFundingEvent } from "./contracts";
import type { RentalFundingTransaction } from "./funding-storage";
import { sumMoney } from "./money";
import { depositOperations, offlineDepositReceipts } from "./offline-deposit-receipts";

const actions = [...depositOperations, "rental.offline.refund"];
type Scope = { tenantId: string; workspaceId: string; orderId: string };

/** 按订单的同一读取快照取得原押金凭据。未确认的线下登记尚未形成资金，不能当成收押。 */
export async function depositReceiptBook(tx: RentalFundingTransaction, scope: Scope, events: readonly RentalFundingEvent[]) {
  const deposits = events.filter(row => row.instrument === "deposit" && row.provider === "offline");
  const { tenantId, workspaceId, orderId } = scope;
  const registrations = await tx.rentalOfflinePaymentRegistration.findMany({
    where: { ...scope, instrument: "deposit", status: "confirmed" }, take: deposits.length + 1,
    select: { id: true, status: true, paymentMethod: true, fundingEventId: true, confirmedAt: true,
      confirmedBy: true, evidenceFileAssetId: true, amount: true, instrument: true }
  });
  const logs = await tx.operationLog.findMany({ where: { tenantId, workspaceId, rentalOrderId: orderId,
    action: { in: depositOperations } }, select: { action: true, detail: true }, take: deposits.length + 1 });
  return offlineDepositReceipts(deposits, registrations, logs);
}

/** 删除排队先取与收款登记、退款确认相同的订单锁。未采用的附件仍可按原文件流程清理。 */
export async function assertOfflineProofRemovable(tx: RentalFundingTransaction, tenantId: string, orderId: string, evidenceFileAssetId: string) {
  const [order] = await tx.$queryRaw<Array<{ workspaceId: string }>>`
    SELECT "workspaceId" FROM rental_orders WHERE id=${orderId} AND "tenantId"=${tenantId} FOR UPDATE`;
  if (!order?.workspaceId) throw new ConflictException("原凭证的订单范围待核对");
  const scope = { tenantId, orderId, workspaceId: order.workspaceId };
  if (await tx.rentalOfflinePaymentRegistration.findFirst({ where: { ...scope, evidenceFileAssetId }, select: { id: true } }))
    throw new ConflictException("该凭证已关联线下收款登记，不能删除");
  await assertUnusedDispositionProof(tx, scope, evidenceFileAssetId);
}

export async function assertUnusedDispositionProof(tx: RentalFundingTransaction, scope: Scope, evidenceFileAssetId: string) {
  const { tenantId, workspaceId, orderId } = scope;
  if (await tx.operationLog.findFirst({ where: { tenantId, workspaceId, rentalOrderId: orderId, action: { in: actions },
    detail: { path: ["request", "evidenceFileAssetId"], equals: evidenceFileAssetId } }, select: { id: true } }))
    throw new ConflictException("该凭证已关联处置记录，请核对原操作");
}

export async function checkOfflineSource(tx: RentalFundingTransaction, scope: Scope, events: readonly RentalFundingEvent[],
  source: RentalFundingEvent, amount: number, evidenceFileAssetId: string) {
  const { tenantId, workspaceId, orderId } = scope;
  // 员工确认先锁登记再取订单锁。此处只读已提交登记，避免反向加锁。
  const registrations = await tx.rentalOfflinePaymentRegistration.findMany({ where: { ...scope,
    OR: [{ fundingEventId: source.id }, { evidenceFileAssetId }] }, take: 2 });
  const [registration] = registrations;
  if (registrations.some(row => row.evidenceFileAssetId === evidenceFileAssetId))
    throw new ConflictException("不能将原收款凭证用作退款或抵扣凭证");
  if (registrations.length !== 1 || !registration || registration.status !== "confirmed" || !registration.confirmedBy
    || !registration.confirmedAt || registration.instrument !== source.instrument || Number(registration.amount) !== source.amount
    || registration.paymentMethod !== source.paymentMethod || source.idempotencyKey !== "staff-offline:" + registration.id)
    throw new ConflictException("原线下收款登记与实收流水未能核对");
  await assertUnusedDispositionProof(tx, scope, evidenceFileAssetId);
  if (source.instrument === "deposit") {
    const receipts = await depositReceiptBook(tx, scope, events);
    const remaining = receipts?.balances.get(source.id);
    if (remaining === undefined) throw new ConflictException("原线下处置与资金流水不一致，请核对原单");
    if (amount > remaining) throw new ConflictException("处置金额超过所选原实收流水的剩余额度");
    return;
  }
  const applied = new Map(events.filter(row => row.provider === "offline" && row.instrument === source.instrument
    && (row.action === "refund" || row.action === "capture")).map(row => [row.id, row]));
  const logs = await tx.operationLog.findMany({ where: { tenantId, workspaceId, rentalOrderId: orderId,
    action: { in: actions.filter(action => action.startsWith(source.instrument + ".")) } },
    select: { detail: true, action: true }, take: applied.size + 1 });
  const invalid = () => new ConflictException("原线下处置与资金流水不一致，请核对原单");
  if (logs.length !== applied.size) throw invalid();
  const consumed = [amount];
  for (const log of logs) {
    const detail = log.detail as { fundingEventId: string; request?: { amount: number; sourceEventId: string;
      idempotencyKey: string; evidenceFileAssetId: string } } | null;
    const event = detail && applied.get(detail.fundingEventId), request = detail?.request;
    if (!event || !request?.sourceEventId || !request.evidenceFileAssetId || event.amount !== request.amount
      || event.amount <= 0 || event.idempotencyKey !== request.idempotencyKey
      || log.action !== event.instrument + ".offline." + event.action) throw invalid();
    applied.delete(event.id);
    if (request.sourceEventId === source.id) consumed.push(event.amount);
  }
  if (sumMoney(consumed) > source.amount) throw new ConflictException("处置金额超过所选原实收流水的剩余额度");
}
