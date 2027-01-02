/** 同一获权订单内补读整单归还的原处置。仅投影已核领取根份额，不写分配收据或推定缺失的交接。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { assetPossession } from "./asset-possession";
import { decodePossessionJson, returnBatchKey } from "./postgres-asset-possession";
import { warehouseReceipt, type Shipment } from "./postgres-asset-utilization-possession";
import { requestFingerprint as hash } from "./postgres-idempotency";
import type { InsuranceScope } from "./rental-insurance-ports";
import type { InsuranceAllocationOrigin } from "./rental-insurance-subject-origins";

const disposition = z.object({
  allocationId: assetProfileId, reservationId: assetProfileId, id: assetProfileId,
  quantity: z.number().int().positive().safe(), locationId: assetProfileId, returnBatchKey,
  receivedAt: z.date(), recordedAt: z.date(), inspectionId: assetProfileId.nullable(),
  inspectionStage: z.string().nullable(), inspectedAt: z.date().nullable(),
  outgoing: z.boolean()
});
const carrierEvent = z.object({
  id: assetProfileId, type: z.enum(["outbound_dispatched", "customer_signed", "customer_handoff", "warehouse_received"]),
  at: z.date(), recordedAt: z.date(), evidence: z.unknown()
});
const carrierProof = z.array(assetProfileId).min(1).max(50);
type Order = {
  fulfillmentMode: string; actualRentalStartAt: Date | null;
  fulfillmentLocationId: string; returnLocationId: string | null;
};

/** 原事件只用于核交寄与仓库实收，文件标识、运单和客户资料不进入保险来源投影。 */
async function readCarrierReturn(tx: Prisma.TransactionClient, scope: InsuranceScope) {
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT id,type,"occurredAt" AS at,"createdAt" AS "recordedAt",
      CASE WHEN octet_length("evidenceFileAssetIds"::text)<=16384 THEN "evidenceFileAssetIds" END AS evidence
    FROM rental_carrier_shipment_events
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND "orderId"=${scope.orderId}
      AND type IN ('outbound_dispatched','customer_signed','customer_handoff','warehouse_received')
    ORDER BY "occurredAt",id LIMIT 5`);
  const parsed = z.array(carrierEvent).max(4).safeParse(rows);
  if (!parsed.success) throw new ConflictException("原保险承运归还依据缺失或超过核验范围");
  const shipment: Shipment = { events: [] };
  for (const event of parsed.data) {
    const verified = carrierProof.safeParse(decodePossessionJson(event.evidence)).success
      && event.at <= event.recordedAt && event.recordedAt.getTime() <= Date.now();
    if (event.type === "outbound_dispatched") {
      if (shipment.dispatched || !verified) shipment.conflict = true;
      shipment.dispatched = { id: event.id, at: event.at.getTime() };
    } else if (event.type === "warehouse_received") {
      if (shipment.received !== undefined || !verified) shipment.conflict = true;
      shipment.received = event.at.getTime();
    } else shipment.events.push({ id: event.id, type: event.type, at: event.at.toISOString(), verified });
  }
  return { shipment, version: hash(parsed.data.map(event => ({ ...event,
    at: event.at.toISOString(), recordedAt: event.recordedAt.toISOString() }))) };
}

export async function readInsuranceAllocationReturns(tx: Prisma.TransactionClient, scope: InsuranceScope,
  order: Order, origins: InsuranceAllocationOrigin[], states: ReadonlyMap<string, string>):
  Promise<{ origins: InsuranceAllocationOrigin[]; version: string | null }> {
  // 拆出的归还子行已有自己的原收据。整单归还只补最后仍保留原领取身份的根行。
  const candidates = origins.filter(origin => origin.status === "available" && origin.returned === null
    && origin.allocationId === origin.pickup.sourceAllocationId && states.get(origin.allocationId) === "returned");
  if (!candidates.length) return { origins, version: null };
  const rows = await tx.$queryRaw<unknown[]>(sql`
    SELECT a.id AS "allocationId",r.id AS "reservationId",d.id,d.quantity,d."locationId",d."returnBatchKey",
      d."receivedAt",d."createdAt" AS "recordedAt",d."inspectionId",i.stage AS "inspectionStage",i."createdAt" AS "inspectedAt",
      EXISTS (SELECT 1 FROM rental_order_changes c WHERE c."tenantId"=o."tenantId" AND c."workspaceId"=o."workspaceId"
        AND c."orderId"=o.id AND c.type='post_pickup_exchange' AND c.status='applied'
        AND c.request->>'allocationId'=a.id) AS outgoing
    FROM rental_orders o JOIN rental_allocations a ON a."orderId"=o.id
    JOIN jsonb_to_recordset(${JSON.stringify(candidates.map(origin => ({ id: origin.allocationId, itemGroupId: origin.itemGroupId })))}::jsonb)
      AS requested(id text,"itemGroupId" text) ON requested.id=a.id
    JOIN rental_order_lines l ON l.id=a."orderLineId" AND l."orderId"=o.id
    JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
      AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=requested."itemGroupId" AND r.quantity>=a.quantity
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    JOIN rental_stock_dispositions d ON d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId" AND d."orderId"=o.id
      AND d."itemGroupId"=r."itemGroupId" AND d."assetId" IS NOT DISTINCT FROM a."assetId"
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)
    LEFT JOIN rental_inspection_records i ON i.id=d."inspectionId" AND i."tenantId"=o."tenantId"
      AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
    WHERE o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId} AND o.id=${scope.orderId}
      AND a.status='returned' AND (a.metadata->'returnReceipt' IS NULL OR a.metadata->'returnReceipt'='null'::jsonb)
    ORDER BY a.id,r.id,d.id LIMIT 2001`);
  const parsed = z.array(disposition).max(2000).safeParse(rows);
  if (!parsed.success) throw new ConflictException("原保险归还处置不可核对或超过核验范围");
  const byAllocation = new Map<string, z.infer<typeof disposition> | null>();
  for (const row of parsed.data) byAllocation.set(row.allocationId, byAllocation.has(row.allocationId) ? null : row);
  const carrier = order.fulfillmentMode === "carrier_shipping" ? await readCarrierReturn(tx, scope) : null;
  const mapped = origins.map(origin => {
    if (origin.status !== "available" || origin.returned !== null || states.get(origin.allocationId) !== "returned") return origin;
    const row = byAllocation.get(origin.allocationId);
    if (!row || row.outgoing || row.returnBatchKey.startsWith("exchange:") || row.quantity !== origin.quantity
      || row.locationId !== (order.returnLocationId ?? order.fulfillmentLocationId)
      || row.receivedAt > row.recordedAt || row.recordedAt.getTime() > Date.now()
      || row.receivedAt.getTime() < Date.parse(origin.pickup.pickedUpAt)
      || row.inspectionId && (row.inspectionStage !== "return" || !row.inspectedAt || row.inspectedAt > row.receivedAt)) return origin;
    let returnedAt = row.receivedAt.toISOString();
    if (carrier) {
      if (warehouseReceipt(carrier.shipment, order.actualRentalStartAt, row.receivedAt) === undefined) return origin;
      const held = assetPossession({ id: origin.allocationId, status: "returned", current: true, exchangeId: null,
        pickupReceipt: origin.pickup, returnReceipt: { batchId: row.returnBatchKey, returnedAt,
          sourceAllocationId: origin.pickup.sourceAllocationId } },
      { orderStartAt: order.actualRentalStartAt?.toISOString() ?? null, events: carrier.shipment.events });
      if (held.status !== "closed" || !held.endAt) return origin;
      returnedAt = held.endAt;
    } else if (origin.pickup.basis === "carrier_signature") return origin;
    return { ...origin, returned: { batchId: row.returnBatchKey, returnedAt,
      sourceAllocationId: origin.pickup.sourceAllocationId, orderLineId: origin.orderLineId, quantity: origin.quantity } };
  });
  return { origins: mapped, version: hash([parsed.data.map(row => ({ ...row, receivedAt: row.receivedAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(), inspectedAt: row.inspectedAt?.toISOString() ?? null })), carrier?.version ?? null]) };
}
