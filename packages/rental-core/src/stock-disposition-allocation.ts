/** 关联已获权的原单和仓库实收。整单最后一批可没有分批交回凭据，不能用实收时间补签交接。 */
import type { RentalAllocation, RentalOrder, RentalStockDisposition } from "./contracts";

export function dispositionPartKey(reservationId: string, allocationId: string) {
  return reservationId + ":" + allocationId;
}

export function linkDispositionAllocations(order: RentalOrder, workspaceId: string, receipts: RentalStockDisposition[]) {
  const reservations = new Map(order.reservations.map(row => [row.id, row]));
  const lines = new Set(order.lines.map(row => row.id));
  const parts = new Map<string, RentalAllocation | null>();
  const quantities = new Map<string, number>();
  for (const part of order.allocations) {
    const id = part.metadata?.reservationId;
    if (part.status !== "returned" || !id || !part.id || part.orderId !== order.id) continue;
    const reservation = reservations.get(id);
    const key = dispositionPartKey(id, part.id);
    const valid = reservation?.orderId === order.id && lines.has(part.orderLineId)
      && reservation.orderLineId === part.orderLineId && reservation.itemGroupId === part.itemGroupId
      && Number.isSafeInteger(part.quantity) && part.quantity > 0;
    parts.set(key, valid && !parts.has(key) ? part : null);
    quantities.set(id, valid ? (quantities.get(id) ?? 0) + part.quantity : Infinity);
  }
  // 批号本身可含冒号。相同份额出现多份处置时不能按顺序选取其一。
  const keys = receipts.map(row => {
    const prefix = row.returnBatchKey + ":";
    return row.returnBatchKey && row.dedupeKey.startsWith(prefix) ? row.dedupeKey.slice(prefix.length) : "";
  });
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) parts.delete(key);
    seen.add(key);
  }
  return receipts.map((row, index) => {
    const part = parts.get(keys[index]);
    const reservationId = part?.metadata?.reservationId;
    const reservation = reservationId && reservations.get(reservationId);
    if (!part || !reservation || row.workspaceId !== workspaceId || row.tenantId !== order.tenantId || row.orderId !== order.id
      || row.locationId !== (order.returnLocationId ?? order.fulfillmentLocationId)
      || row.quantity !== part.quantity || row.itemGroupId !== part.itemGroupId || row.assetId !== part.assetId
      || !Number.isSafeInteger(reservation.releasedQuantity) || reservation.releasedQuantity > reservation.quantity
      || (quantities.get(reservation.id) ?? Infinity) > reservation.releasedQuantity) return row;
    const at = Date.parse(row.receivedAt), handover = part.metadata?.returnReceipt;
    if (!(at >= Date.parse(order.createdAt) && at <= Date.parse(row.createdAt))) return row;
    if (handover && (handover.batchId !== row.returnBatchKey || handover.orderLineId !== part.orderLineId
      || handover.quantity !== row.quantity || !(Date.parse(handover.returnedAt) <= at))) return row;
    if (row.returnBatchKey.startsWith("exchange:") && (!handover || row.returnBatchKey !== "exchange:" + part.metadata?.exchangeId)) return row;
    return { ...row, allocation: { orderLineId: part.orderLineId, allocationId: part.id } };
  });
}
