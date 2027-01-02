/** 管理端与员工 SDK 共用的只读凭证匹配。退款只由采购读口核验，不能按金额、发生月份或批次相同猜出退货关联。 */
import type { AssetExitView } from "./asset-exit";
import type { PurchaseRefund, PurchaseReturnView } from "./asset-purchase-returns";

export interface AssetExitPurchaseRefund {
  id: string; revision: number; operationId: string; recordedAt: string; refund: PurchaseRefund;
  /** 仅退款的两个标识均为空。其它实物退回可沿原关联回到另一张退出单。 */
  returnId: string | null; exitId: string | null;
}

/** undefined 表示两次读取的对象或修订不符，须重读。null 表示缺少可读的资金依据。 */
export function exitPurchaseRefunds(view: AssetExitView, claimId: string, result: PurchaseReturnView): AssetExitPurchaseRefund[] | null | undefined {
  const origin = view.origins?.find(row => row.claimId === claimId);
  const claim = result.claims?.[0];
  const through = Date.parse(view.observedAt);
  const { disposition, fields } = view.record;
  if (!Number.isFinite(through) || !origin?.purchase || !disposition || result.timeZone !== view.timeZone
    || !claim || result.claims.length !== 1 || claim.claimId !== claimId || claim.acquisitionId !== origin.acquisitionId || claim.lineId !== origin.lineId
    || claim.receiptType !== origin.receiptType || claim.receiptId !== origin.receiptId || claim.claimQuantity !== origin.claimQuantity
    || claim.itemGroupId !== view.record.source.itemGroupId || claim.locationId !== origin.locationId || claim.unit !== origin.unit
    || claim.supplierName !== origin.supplierName || claim.lineQuantity !== origin.lineQuantity
    || claim.supplierName !== fields.recipient || claim.acquisitionRevision < origin.documentRevision
    || claim.handovers.revision !== claim.handovers.entries.length) return undefined;
  const { purchase } = origin;
  if (!view.historical) {
    if (claim.acquisitionRevision !== origin.documentRevision || claim.receivedQuantity !== origin.receivedQuantity
      || claim.returnedQuantity !== purchase.returnedQuantity || claim.remainingQuantity !== purchase.remainingQuantity) return undefined;
    // 同一交接余量也可能已被另一个来源占用，当前份额自身的修订不一定改变。
    const candidates = purchase.options;
    const options = claim.handovers.options.filter(row => row.exitId === view.record.id);
    if (!candidates || options.length !== candidates.length || options.some((row, i) =>
      row.exitRevision !== disposition.revision || row.physicalId !== disposition.sourceId || row.targetId !== fields.target.id
      || row.rootId !== candidates[i].rootId || row.availableQuantity !== candidates[i].availableQuantity)) return undefined;
  }
  const observed = (row: { recordedAt: string }) => !view.historical || Date.parse(row.recordedAt) <= through;
  const links = claim.handovers.entries.filter(observed);
  if (links.length !== purchase.entries.length || links.some((row, index) => {
    const entry = purchase.entries[index];
    const { handover } = row;
    return row.id !== entry.id || row.claimId !== claimId || row.revision !== entry.revision || row.quantity !== entry.quantity
      || row.acquisitionRevision !== entry.acquisitionRevision || row.operationId !== entry.operationId || row.recordedAt !== entry.recordedAt
      || handover.exitId !== entry.exitId || handover.rootId !== entry.rootId || handover.physicalId !== entry.physicalId
      || handover.exitRevision !== entry.exitRevision || handover.targetId !== entry.targetId || handover.handedOverAt !== entry.handedOverAt
      || handover.locationId !== entry.locationId || handover.targetLocationId !== entry.targetLocationId || handover.recipient !== entry.recipient;
  })) return undefined;
  if (!claim.refunds) return null;
  if (claim.refunds.revision !== claim.refunds.entries.length || claim.refunds.currency !== view.record.source.currency) return undefined;
  const returns = new Map(links.map(row => [row.id, row.handover]));
  const seen = new Set<string>();
  const rows: AssetExitPurchaseRefund[] = [];
  for (const entry of claim.refunds.entries.filter(observed)) {
    const { id, revision, operationId, recordedAt, refund, returnId } = entry;
    const handover = returnId === null ? null : returns.get(returnId);
    if (entry.claimId !== claimId || entry.receiptId !== claim.receiptId || entry.lineId !== claim.lineId
      || entry.acquisitionId !== claim.acquisitionId || entry.acquisitionRevision > origin.documentRevision
      || !(Date.parse(recordedAt) <= through && Date.parse(refund.recordedAt) <= Date.parse(recordedAt))
      || refund.kind !== fields.target.kind || refund.currency !== claim.refunds.currency || seen.has(refund.refundId)
      || returnId !== null && (!handover || handover.kind !== refund.kind || handover.targetId !== refund.targetId)) return undefined;
    seen.add(refund.refundId);
    rows.push({ id, revision, operationId, recordedAt, refund, returnId, exitId: handover?.exitId ?? null });
  }
  return rows;
}
