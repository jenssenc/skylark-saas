/** 检查只沿本单原预占、实物收据和已生效换货快照定位。当前型号、保管人和合作协议不能证明交接当时的身份。 */
import { isDeepStrictEqual } from "node:util";
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId as id } from "./asset-operating-profile";
import type { ClaimGap } from "./inspection-claims";
import { returnBatchKey } from "./postgres-asset-possession";

const quantity = z.number().int().positive().safe();
const millis = z.number().int().safe();
const part = z.object({ allocationId: id, quantity });
const returnProof = z.object({ batchId: returnBatchKey, returnedAt: z.string().datetime({ offset: true }),
  sourceAllocationId: id, orderLineId: id, quantity });
const receiptItem = z.object({ id, orderId: id, orderLineId: id, itemGroupId: id.nullable(), assetId: id.nullable(), quantity,
  status: z.enum(["picked_up", "consumed", "returned"]), reservationId: id.nullable(), pickup: z.unknown() });
export const inspectedBatch = z.object({
  id, stage: z.enum(["pickup", "return"]), createdAt: millis, exchangeId: id.nullish(), baselineInspectionId: id.nullish(),
  pickupItems: z.array(part.extend({ itemGroupId: id, assetId: id.nullish() })), returnedItems: z.array(part),
  arrivals: z.array(id), receiptMatches: z.literal(true), receiptMembers: z.array(receiptItem).max(2000).nullable()
});
export const inspectedAllocations = z.array(z.object({
  id, status: z.string(), quantity, orderLineId: id, itemGroupId: id.nullable(), assetId: id.nullable(),
  reservationId: id.nullable(), locationId: id.nullable(), linked: z.boolean(),
  pickup: z.unknown(), returned: z.unknown(), exchangeId: id.nullable(), incomingAt: millis.nullable(), outgoingAt: millis.nullable(),
  dispositionId: id.nullable(), inspectionId: id.nullable(), arrival: id.nullable(), batch: returnBatchKey.nullable(),
  receivedAt: millis.nullable(), recordedAt: millis.nullable(), exchangeLocationId: id.nullable()
})).max(2000);
type Batch = z.infer<typeof inspectedBatch>;
type Allocation = z.infer<typeof inspectedAllocations>[number];

// 换货会改写原订单行的型号；换出核变更前的分配，换入核变更后的原领取份额。
export const claimAllocationRows = sql`(
  SELECT coalesce(jsonb_agg(audit ORDER BY audit.id, audit."reservationId", audit."dispositionId"), '[]'::jsonb) FROM (
    SELECT a.id,a.status,a.quantity,a."orderLineId",r."itemGroupId",a."assetId",r.id AS "reservationId",r."locationId",
      (l.id IS NOT NULL AND r.id IS NOT NULL AND r.quantity >= a.quantity
        AND (a."assetId" IS NULL OR (asset.id IS NOT NULL AND a.quantity=1))
        AND (a.metadata->>'locationId' IS NULL OR a.metadata->>'locationId'=r."locationId")) AS linked,
      a.metadata->'pickupReceipt' AS pickup,a.metadata->'returnReceipt' AS returned,a.metadata->>'exchangeId' AS "exchangeId",
      EXTRACT(EPOCH FROM incoming."appliedAt")*1000 AS "incomingAt",
      EXTRACT(EPOCH FROM outgoing."appliedAt")*1000 AS "outgoingAt",outgoing.request->>'exchangeLocationId' AS "exchangeLocationId",
      d.id AS "dispositionId",d."inspectionId",d."locationId" AS arrival,d."returnBatchKey" AS batch,
      EXTRACT(EPOCH FROM d."receivedAt")*1000 AS "receivedAt",EXTRACT(EPOCH FROM d."createdAt")*1000 AS "recordedAt"
    FROM rental_allocations a
    LEFT JOIN rental_order_lines l ON l.id=a."orderLineId" AND l."orderId"=o.id
    LEFT JOIN rental_assets asset ON asset.id=a."assetId" AND asset."tenantId"=o."tenantId" AND asset."workspaceId"=o."workspaceId"
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
      AND r."orderLineId"=a."orderLineId" AND (r."itemGroupId"=a."itemGroupId" OR a."itemGroupId" IS NULL
        AND a."assetId" IS NOT NULL AND r.id=a.metadata->>'reservationId')
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    LEFT JOIN rental_stock_dispositions d ON d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId" AND d."orderId"=o.id
      AND d."itemGroupId"=r."itemGroupId" AND d."assetId" IS NOT DISTINCT FROM a."assetId" AND d.quantity=a.quantity
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)
    LEFT JOIN rental_order_changes incoming ON incoming.id=a.metadata#>>'{pickupReceipt,batchId}'
      AND incoming."tenantId"=o."tenantId" AND incoming."workspaceId"=o."workspaceId" AND incoming."orderId"=o.id
      AND incoming.type='post_pickup_exchange' AND incoming.status='applied' AND incoming.request->>'orderLineId'=a."orderLineId"
      AND incoming.request->>'replacementAssetId' IS NOT DISTINCT FROM a."assetId"
      AND incoming.request->>'replacementItemGroupId'=r."itemGroupId"
      AND incoming."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object(
        'id',a.metadata#>>'{pickupReceipt,sourceAllocationId}','orderLineId',a."orderLineId",'itemGroupId',r."itemGroupId",
        'status','picked_up','quantity',a.metadata#>'{pickupReceipt,quantity}',
        'metadata',jsonb_build_object('reservationId',r.id,'pickupReceipt',a.metadata->'pickupReceipt')))
    LEFT JOIN rental_order_changes outgoing ON outgoing.id=a.metadata->>'exchangeId' AND outgoing."tenantId"=o."tenantId"
      AND outgoing."workspaceId"=o."workspaceId" AND outgoing."orderId"=o.id AND outgoing.type='post_pickup_exchange'
      AND outgoing.status='applied' AND outgoing.request->>'orderLineId'=a."orderLineId" AND outgoing.request->>'allocationId'=a.id
      AND outgoing."beforeSnapshot"#>>'{allocation,assetId}' IS NOT DISTINCT FROM a."assetId"
      AND outgoing."beforeSnapshot"#>'{allocation,metadata,pickupReceipt}' IS NOT DISTINCT FROM a.metadata->'pickupReceipt'
      AND outgoing."beforeSnapshot"->'allocation' @> jsonb_build_object('id',a.id,'orderLineId',a."orderLineId",
        'itemGroupId',r."itemGroupId",'quantity',a.quantity,'status','picked_up')
      AND outgoing."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object('id',a.id,'status','returned',
        'metadata',jsonb_build_object('returnReceipt',a.metadata->'returnReceipt')))
    WHERE a."orderId"=o.id AND (a.status IN ('picked_up','returned','consumed') OR a.metadata->'pickupReceipt' IS NOT NULL)
    ORDER BY a.id LIMIT 2001
  ) audit
)`;

interface Subject {
  allocationId: string; quantity: number; itemGroupId: string; assetId: string | null;
  locationId: string; baselineInspectionId: string | null; pickedUpAt: string | null;
}

function matchesReceipt(item: z.infer<typeof receiptItem>, row: Allocation, quantity: number) {
  return row.orderLineId === item.orderLineId && row.assetId === item.assetId && item.quantity === quantity
    && (!item.itemGroupId || item.itemGroupId === row.itemGroupId)
    && (!item.reservationId || item.reservationId === row.reservationId)
    && isDeepStrictEqual(item.pickup, row.pickup);
}

export function inspectionSubjects(order: { id: string; inspections: Batch[]; allocations: Allocation[]; pickupSite: string; returnSite: string }) {
  const inspections = new Map(order.inspections.map(record => [record.id, record]));
  if (inspections.size !== order.inspections.length) throw new ConflictException("原检查对应多个办理回执");
  const replacements = new Map<string, Batch | null>();
  for (const batch of order.inspections) {
    if (batch.stage === "pickup" && batch.exchangeId) replacements.set(batch.exchangeId,
      replacements.has(batch.exchangeId) ? null : batch);
  }
  const rows = new Map<string, Allocation | null>();
  for (const row of order.allocations) rows.set(row.id, rows.has(row.id) ? null : row);
  const portions = new Map<string, Allocation[]>();
  const byInspection = new Map<string, Subject[]>();
  const bind = (key: string, value: Subject) => {
    const list = byInspection.get(key) ?? [];
    list.push(value);
    byInspection.set(key, list);
  };
  const receipts = new Map<string, Map<string, z.infer<typeof receiptItem>>>();
  for (const batch of order.inspections) {
    if (!batch.receiptMembers) continue;
    const items = new Map(batch.receiptMembers.map(item => [item.id, item]));
    if (items.size !== batch.receiptMembers.length || batch.receiptMembers.some(item => item.orderId !== order.id))
      throw new ConflictException("检查回执的分配重复或与原订单不符");
    receipts.set(batch.id, items);
    for (const item of batch.receiptMembers) {
      const row = rows.get(item.id);
      if (item.status === "consumed" && row?.linked && row.status === "consumed" && !row.assetId
        && row.itemGroupId && row.locationId && matchesReceipt(item, row, row.quantity)) {
        bind(batch.id, { allocationId: row.id, quantity: row.quantity, itemGroupId: row.itemGroupId, assetId: null,
          locationId: row.locationId, baselineInspectionId: null, pickedUpAt: null });
      }
    }
  }
  for (const row of rows.values()) {
    if (!row?.linked) continue;
    const pickup = allocationPickupReceiptSchema.safeParse(row.pickup).data;
    if (!pickup) continue;
    const list = portions.get(pickup.sourceAllocationId) ?? [];
    list.push(row);
    portions.set(pickup.sourceAllocationId, list);
  }
  // 部分归还拆行沿原领取号合计。原领取展示原量，归还只展示本批实际处置量。
  const origins = new Map<string, { at: string; baseline: string | null; exchange: string | null }>();
  for (const [sourceId, parts] of portions) {
    const source = rows.get(sourceId);
    const pickup = allocationPickupReceiptSchema.safeParse(source?.pickup).data;
    if (!source?.linked || !source.itemGroupId || !source.locationId || !pickup || pickup.sourceAllocationId !== sourceId
      || !["picked_up", "returned"].includes(source.status)
      || source.orderLineId !== pickup.orderLineId || parts.reduce((sum, part) => sum + part.quantity, 0) !== pickup.quantity
      || parts.some(part => part.reservationId !== source.reservationId || part.orderLineId !== source.orderLineId
        || part.assetId !== source.assetId || part.id !== sourceId && (part.assetId || part.status !== "returned" || !part.returned)
        || !isDeepStrictEqual(part.pickup, source.pickup))) continue;
    const incoming = pickup.basis === "exchange";
    const baseline = incoming ? replacements.get(pickup.batchId) : inspections.get(pickup.batchId);
    if (incoming && source.incomingAt !== Date.parse(pickup.pickedUpAt)) continue;
    const issuedRow = receipts.get(pickup.batchId)?.get(source.id);
    if (!incoming && baseline?.receiptMembers && (!issuedRow || issuedRow.status !== "picked_up"
      || !matchesReceipt(issuedRow, source, pickup.quantity))) continue;
    const verified = baseline?.stage === "pickup" && (incoming
      ? baseline.createdAt === source.incomingAt && baseline.pickupItems.length === 1 && baseline.pickupItems.some(item =>
        item.allocationId === source.id && item.itemGroupId === source.itemGroupId && (item.assetId ?? null) === source.assetId
        && item.quantity === pickup.quantity)
      : pickup.basis !== "direct_handover" && !baseline.exchangeId && baseline.createdAt === Date.parse(pickup.recordedAt));
    if (verified) bind(baseline.id, { allocationId: source.id, quantity: pickup.quantity, itemGroupId: source.itemGroupId,
      assetId: source.assetId, locationId: source.locationId, baselineInspectionId: null, pickedUpAt: null });
    origins.set(sourceId, { at: pickup.pickedUpAt, baseline: verified ? baseline.id : null, exchange: incoming ? pickup.batchId : null });
  }
  for (const row of rows.values()) {
    if (!row?.linked || row.status !== "returned" || !row.inspectionId || !row.arrival || !row.itemGroupId) continue;
    const batch = inspections.get(row.inspectionId);
    if (batch?.stage !== "return" || row.receivedAt == null || row.recordedAt == null || row.receivedAt < batch.createdAt
      || row.receivedAt > row.recordedAt) continue;
    const original = receipts.get(batch.id)?.get(row.id);
    if (batch.receiptMembers && (!original || original.status !== "returned" || row.returned != null
      || !matchesReceipt(original, row, row.quantity))) continue;
    const pickup = allocationPickupReceiptSchema.safeParse(row.pickup).data;
    const origin = pickup && origins.get(pickup.sourceAllocationId);
    const receipt = returnProof.safeParse(row.returned).data;
    const exchangeOut = !!batch.exchangeId && row.batch === `exchange:${batch.exchangeId}`;
    if (row.returned != null && !receipt || batch.returnedItems.length && (!receipt || !batch.returnedItems.some(item =>
      item.allocationId === row.id && item.quantity === row.quantity))
      || receipt && (receipt.orderLineId !== row.orderLineId || receipt.quantity !== row.quantity || receipt.batchId !== row.batch
        || receipt.sourceAllocationId !== (pickup?.sourceAllocationId ?? row.id) || Date.parse(receipt.returnedAt) > row.receivedAt
        || origin && Date.parse(receipt.returnedAt) < Date.parse(origin.at))) continue;
    if (exchangeOut) {
      if (!receipt || batch.exchangeId !== row.exchangeId || batch.createdAt !== row.outgoingAt
        || row.outgoingAt !== Date.parse(receipt.returnedAt) || row.arrival !== (row.exchangeLocationId ?? order.pickupSite)) continue;
    } else if (row.arrival !== order.returnSite || row.outgoingAt != null || (batch.exchangeId ?? null) !== (origin?.exchange ?? null)) continue;
    const baseline = origin?.baseline;
    const agrees = baseline && (!batch.baselineInspectionId || batch.baselineInspectionId === baseline)
      && Date.parse(origin.at) <= batch.createdAt;
    bind(batch.id, { allocationId: row.id, quantity: row.quantity, itemGroupId: row.itemGroupId, assetId: row.assetId,
      locationId: row.arrival, baselineInspectionId: agrees ? baseline : null, pickedUpAt: origin?.at ?? null });
  }

  return (batch: Batch, allocationId: string | null | undefined, gaps: Set<ClaimGap>) => {
    const members = byInspection.get(batch.id) ?? [];
    const returning = batch.stage === "return";
    const expected = batch.receiptMembers?.length ?? (returning ? batch.arrivals.length : batch.pickupItems.length);
    const complete = expected === members.length && (!returning || batch.arrivals.length === expected)
      && (!batch.returnedItems.length || batch.returnedItems.length === expected);
    const subject = allocationId ? members.find(row => row.allocationId === allocationId)
      : complete && members.length === 1 ? members[0] : undefined;
    if (!subject) gaps.add("allocation_unknown");
    const commonBaseline = complete && members.length && members.every(row => row.baselineInspectionId === batch.baselineInspectionId);
    const baselineInspectionId = subject?.baselineInspectionId ?? (commonBaseline && !allocationId ? batch.baselineInspectionId : null) ?? null;
    if (returning && !baselineInspectionId) gaps.add("baseline_missing");
    const sites = new Set(returning ? batch.arrivals : members.map(member => member.locationId));
    if (!subject && sites.size > 1) throw new ConflictException("检查实物涉及多个地点，须先核对原交接");
    const locationId = subject?.locationId ?? [...sites][0] ?? (returning ? order.returnSite : order.pickupSite);
    return { locationId, baselineInspectionId, allocationId: subject?.allocationId ?? null, assetId: subject?.assetId ?? null,
      quantity: subject?.quantity ?? null, itemGroupId: subject?.itemGroupId ?? null, pickedUpAt: subject?.pickedUpAt ?? null };
  };
}
