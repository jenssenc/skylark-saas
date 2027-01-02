/** 原分配的拆行映射只核同一领取份额的关系与守恒，事故、实际交接和保障适用继续由原件裁定。 */
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId } from "./asset-operating-profile";
import { returnBatchKey } from "./postgres-asset-possession";
import { insuranceSubject, insuranceTime, type InsuranceSubject } from "./rental-insurance";

const returned = z.object({ batchId: returnBatchKey, returnedAt: insuranceTime, sourceAllocationId: assetProfileId,
  orderLineId: assetProfileId, quantity: z.number().int().positive().safe() }).strict();
const origin = insuranceSubject.omit({ kind: true }).extend({ allocationId: assetProfileId });
export const insuranceAllocationOrigin = z.discriminatedUnion("status", [
  origin.extend({ status: z.literal("available"), pickup: allocationPickupReceiptSchema, returned: returned.nullable() }).strict(),
  origin.extend({ status: z.literal("source_missing") }).strict(),
  origin.extend({ status: z.literal("source_conflict") }).strict()
]);
export type InsuranceAllocationOrigin = z.infer<typeof insuranceAllocationOrigin>;
const metadata = z.object({
  pickupReceipt: z.unknown().optional(),
  returnReceipt: z.unknown().optional(),
  reservationId: assetProfileId.nullish()
});
interface Part {
  subject: InsuranceSubject & { kind: "allocation"; allocationId: string };
  status: string;
  metadata: unknown;
}

export function insuranceAllocationOrigins(parts: readonly Part[]): InsuranceAllocationOrigin[] {
  const rows = parts.map(part => {
    const proof = metadata.safeParse(part.metadata ?? {}).data;
    const pickup = allocationPickupReceiptSchema.safeParse(proof?.pickupReceipt).data;
    const receipt = proof?.returnReceipt == null ? null : returned.safeParse(proof.returnReceipt).data;
    const rawSource = proof?.pickupReceipt && typeof proof.pickupReceipt === "object"
      ? assetProfileId.safeParse((proof.pickupReceipt as { sourceAllocationId?: unknown }).sourceAllocationId).data : undefined;
    return { ...part, proof, pickup, receipt, sourceId: pickup?.sourceAllocationId ?? rawSource };
  });
  const byId = new Map(rows.map(row => [row.subject.allocationId, row]));
  const portionsBySource = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.sourceId) continue;
    const portions = portionsBySource.get(row.sourceId) ?? [];
    portions.push(row);
    portionsBySource.set(row.sourceId, portions);
  }
  const consistentSources = new Set<string>();
  for (const [sourceId, portions] of portionsBySource) {
    const source = byId.get(sourceId), pickup = source?.pickup;
    if (!source || !pickup || source.sourceId !== sourceId
      || portions.reduce((sum, row) => sum + row.subject.quantity, 0) !== pickup.quantity) continue;
    const consistent = portions.every(row => {
      const subject = row.subject, receipt = row.receipt;
      if (!row.proof || !row.pickup || subject.kind !== "allocation" || !subject.allocationId
        || !Number.isSafeInteger(subject.quantity) || subject.quantity <= 0
        || !["picked_up", "returned"].includes(row.status) || !isDeepStrictEqual(row.pickup, pickup)
        || pickup.orderLineId !== subject.orderLineId || source.subject.orderLineId !== subject.orderLineId
        || source.subject.itemGroupId !== subject.itemGroupId || source.subject.assetId !== subject.assetId
        || (row.proof.reservationId ?? null) !== (source.proof?.reservationId ?? null) || receipt === undefined) return false;
      if (receipt && (row.status !== "returned" || receipt.orderLineId !== subject.orderLineId
        || receipt.sourceAllocationId !== sourceId || receipt.quantity !== subject.quantity
        || Date.parse(receipt.returnedAt) < Date.parse(pickup.pickedUpAt))) return false;
      // 拆出的数量份额须有自己的实际归还原号，序列化单件始终只占一份。
      return subject.assetId ? subject.quantity === 1 && subject.allocationId === sourceId
        : subject.allocationId === sourceId || row.status === "returned" && receipt !== null;
    });
    if (consistent) consistentSources.add(sourceId);
  }
  return rows.map(row => {
    const { kind: _kind, ...subject } = row.subject;
    if (row.sourceId && row.pickup && row.receipt !== undefined && consistentSources.has(row.sourceId))
      return insuranceAllocationOrigin.parse({ ...subject, status: "available", pickup: row.pickup, returned: row.receipt });
    const missing = row.proof && row.proof.pickupReceipt == null;
    return insuranceAllocationOrigin.parse({ ...subject, status: missing ? "source_missing" : "source_conflict" });
  });
}
