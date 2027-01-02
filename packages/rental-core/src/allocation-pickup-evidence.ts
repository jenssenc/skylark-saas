import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import type { RentalAllocation, RentalAllocationPickupReceipt, RentalOrder } from "./contracts";
import { assetProfileId } from "./asset-operating-profile";

export const allocationPickupReceiptSchema = z.object({
  batchId: assetProfileId,
  basis: z.enum(["direct_handover", "inspection", "carrier_signature", "exchange"]),
  pickedUpAt: z.string().datetime({ offset: true }), recordedAt: z.string().datetime({ offset: true }),
  sourceAllocationId: assetProfileId, orderLineId: assetProfileId, quantity: z.number().int().positive()
}).strict().refine(value => Date.parse(value.pickedUpAt) <= Date.parse(value.recordedAt), "领取时间晚于登记时间");

/** Only called within the original handover/exchange transaction. Partial-return
 * splits retain the original source id and quantity, never create a new pickup. */
export function stampAllocationPickup(row: RentalAllocation,
  evidence: Pick<RentalAllocationPickupReceipt, "batchId" | "basis" | "pickedUpAt" | "recordedAt">): void {
  const parsed = allocationPickupReceiptSchema.safeParse({ ...evidence,
    sourceAllocationId: row.id, orderLineId: row.orderLineId, quantity: row.quantity });
  if (!parsed.success || row.metadata?.pickupReceipt || row.metadata?.returnReceipt) {
    throw new ConflictException("领取原依据无效或已存在，不能覆盖原交付记录");
  }
  row.metadata = { source: "manual", protected: true, assignedAt: evidence.recordedAt,
    ...row.metadata, pickupReceipt: parsed.data };
}

/** 损失只核本件实际交付，不能把计划起租当作提前领取或后续换入的时间。
 * 拆行仍共用原领取凭据。历史无凭据沿原规则，已有凭据冲突时不能退回计划时间。 */
export function inspectionPossessionStart(order: Pick<RentalOrder, "id" | "allocations" | "actualRentalStartAt" | "startAt">,
  allocationId?: string): number {
  const legacy = () => Date.parse(order.actualRentalStartAt ?? order.startAt);
  if (!allocationId) return legacy();
  const row = order.allocations.find(item => item.id === allocationId);
  const invalid = () => new ConflictException("异常关联的领取凭据与原分配不符，请核对实际交付");
  if (!row || row.orderId !== order.id) throw invalid();
  if (row.metadata?.pickupReceipt == null) return legacy();
  const receipt = allocationPickupReceiptSchema.safeParse(row.metadata.pickupReceipt).data;
  if (!receipt || receipt.orderLineId !== row.orderLineId) throw invalid();
  const parts = order.allocations.filter(item => item.metadata?.pickupReceipt?.sourceAllocationId === receipt.sourceAllocationId);
  if (!parts.some(item => item.id === receipt.sourceAllocationId)
    || parts.reduce((sum, item) => sum + item.quantity, 0) !== receipt.quantity) throw invalid();
  for (const item of parts) {
    const proof = allocationPickupReceiptSchema.safeParse(item.metadata?.pickupReceipt).data;
    if (!proof || item.orderId !== order.id || item.orderLineId !== row.orderLineId || item.assetId !== row.assetId
      || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || !["picked_up", "returned"].includes(item.status)
      || item.metadata?.reservationId !== row.metadata.reservationId || proof.orderLineId !== receipt.orderLineId
      || proof.batchId !== receipt.batchId || proof.basis !== receipt.basis || proof.quantity !== receipt.quantity
      || proof.pickedUpAt !== receipt.pickedUpAt || proof.recordedAt !== receipt.recordedAt) throw invalid();
    if (item.id === receipt.sourceAllocationId) continue;
    const returned = item.metadata?.returnReceipt;
    if (item.assetId || item.status !== "returned" || !returned || returned.sourceAllocationId !== receipt.sourceAllocationId
      || returned.orderLineId !== item.orderLineId || returned.quantity !== item.quantity) throw invalid();
  }
  return Date.parse(receipt.pickedUpAt);
}
