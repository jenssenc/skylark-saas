/** 承运成本采用同运单已确认包裹清单、原签收检查或仓库验收收据。旧发运/交寄缺清单仍待核。
 * 原响应中的领取批次与实收处置逐分配关联，不用当前整单、计租终点或承运送达推算内容。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { dispatchMetadata } from "./postgres-dispatch-source";
import { requestFingerprint } from "./postgres-idempotency";
import { readCarrierParcelContents, type CarrierParcelEvent } from "./postgres-carrier-parcel-contents";
import { dispatchCostBasis, type DispatchCostBasis } from "./transport-dispatch-costs";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";

const limit = 10000;
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const allocation = z.object({ id, orderId: id, orderLineId: id, itemGroupId: id, assetId: id.nullish(),
  quantity: z.number().int().positive().safe(), status: z.string(), metadata: dispatchMetadata });
const disposition = z.object({ id, dedupeKey: z.string(), returnBatchKey: z.string(), itemGroupId: id,
  locationId: id, assetId: id.nullable(), quantity: z.number().int().positive().safe(), receivedAt: instant, createdAt: instant });
interface Receipt {
  receiptId: string; requestHash: string; inspectionId: string; inspectedAt: string; orderStatus: string;
  stage: string; actualStartAt: string | null; pickupLocationId: string; returnLocationId: string | null;
  allocations: unknown; dispositions: unknown; allocationOverflow: boolean; dispositionOverflow: boolean;
}

export async function readDispatchCarrierCostContents(tx: Pick<DispatchTx, "$queryRaw">, actor: DispatchActor,
  source: DispatchCostBasis, start: CarrierParcelEvent): Promise<DispatchCostBasis> {
  if (source.task.kind !== "carrier" || !source.task.contentsVersion) return source;
  const task = source.task;
  if (start.tenantId !== actor.tenantId || start.workspaceId !== actor.workspaceId || start.orderId !== task.orderId
    || new Date(start.occurredAt).getTime() !== Date.parse(source.startedAt)) return source;
  const original = (await readCarrierParcelContents(tx, actor, [start])).get(start.id);
  if (start.id === task.eventId) {
    if (!original) return source;
    const { contents, receiptId } = original;
    if (contents.locationId !== source.locationId) return source;
    const goods = contents.items.map(({ allocationId, ...item }) => ({ ...item, allocationId,
      key: JSON.stringify([task.orderId, allocationId]), orderId: task.orderId, locationId: contents.locationId,
      loadedAt: source.startedAt, unloadedAt: source.throughAt }));
    const parcelManifest = { version: contents.version, direction: contents.direction,
      eventId: start.id, receiptId, recordedAt: contents.recordedAt, hash: contents.hash };
    const basis = { ...source, goods, parcelManifest, gaps: [] };
    return dispatchCostBasis.parse({ ...basis, hash: requestFingerprint(basis) });
  }
  // 旧手工里程碑缺清单时保持原依据，即使后来签收也不能推写旧发运内容。
  // 无请求头、只带归还批次号的检查，事件保留批次键，收据保留原 fallbackKey；须由同一检查的处置共同证明。
  const rows = await tx.$queryRaw<Receipt[]>(sql`
    SELECT r.id AS "receiptId",r."requestHash",i.id AS "inspectionId",
      to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "inspectedAt",
      r.response#>>'{order,status}' AS "orderStatus",i.stage,
      r.response#>>'{order,actualRentalStartAt}' AS "actualStartAt",
      r.response#>>'{order,fulfillmentLocationId}' AS "pickupLocationId",r.response#>>'{order,returnLocationId}' AS "returnLocationId",
      jsonb_array_length(snapshot.allocations)>${limit} AS "allocationOverflow",intake.count>${limit} AS "dispositionOverflow",
      CASE WHEN jsonb_array_length(snapshot.allocations)<=${limit}
        THEN (SELECT jsonb_agg(jsonb_build_object('id',a->'id','orderId',a->'orderId','orderLineId',a->'orderLineId',
          'itemGroupId',a->'itemGroupId','assetId',a->'assetId','quantity',a->'quantity','status',a->'status',
          'metadata',jsonb_strip_nulls(jsonb_build_object('reservationId',a#>'{metadata,reservationId}',
            'pickupReceipt',a#>'{metadata,pickupReceipt}','returnReceipt',a#>'{metadata,returnReceipt}'))))
          FROM jsonb_array_elements(snapshot.allocations) a
          WHERE i.stage='pickup' AND a->>'status' IN ('picked_up','consumed') OR i.stage='return' AND a->>'status'='returned')
      END AS allocations,
      CASE WHEN intake.count<=${limit} THEN intake.rows END AS dispositions
    FROM rental_carrier_shipment_events e
    JOIN rental_order_idempotency_records r ON r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId"
      AND r."orderId"=e."orderId" AND r.action='order.inspection' AND r.status='succeeded'
    JOIN rental_inspection_records i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId"
      AND i."orderId"=r."orderId" AND i.id=r.response#>>'{inspection,id}'
      AND i.stage=CASE WHEN e.type='customer_signed' THEN 'pickup' ELSE 'return' END
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(r.response#>'{order,allocations}')='array'
      THEN r.response#>'{order,allocations}' END AS allocations) snapshot
    LEFT JOIN LATERAL (SELECT count(*) AS count,min(d."returnBatchKey") AS batch,
      count(DISTINCT d."returnBatchKey") AS batches,jsonb_agg(jsonb_build_object('id',d.id,'dedupeKey',d."dedupeKey",
      'returnBatchKey',d."returnBatchKey",'itemGroupId',d."itemGroupId",'locationId',d."locationId",'assetId',d."assetId",'quantity',d.quantity,
      'receivedAt',to_char(d."receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'createdAt',to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY d.id) AS rows
      FROM (SELECT d.* FROM rental_stock_dispositions d WHERE d."tenantId"=r."tenantId" AND d."workspaceId"=r."workspaceId"
        AND d."orderId"=r."orderId" AND d."inspectionId"=i.id AND i.stage='return'
        ORDER BY d.id LIMIT ${limit + 1}) d) intake ON TRUE
    WHERE e."tenantId"=${actor.tenantId} AND e."workspaceId"=${actor.workspaceId} AND e."orderId"=${task.orderId}
      AND e.id=${task.eventId} AND e.type IN ('customer_signed','warehouse_received')
      AND r.response#>>'{order,id}'=r."orderId" AND r.response#>>'{order,tenantId}'=r."tenantId"
      AND r.response#>>'{order,fulfillmentMode}'='carrier_shipping'
      AND r.response#>>'{inspection,orderId}'=r."orderId" AND r.response#>>'{inspection,tenantId}'=r."tenantId"
      AND r.response#>>'{inspection,stage}'=i.stage
      AND r.response#>>'{inspection,createdAt}'=to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND (e.type='customer_signed' AND e."idempotencyKey"=encode(sha256(convert_to(concat(e."orderId",':carrier-signed'),'UTF8')),'hex')
        AND r.response#>>'{order,actualRentalStartAt}'=to_char(e."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(snapshot.allocations,'[]'::jsonb)) a
          WHERE a#>>'{metadata,pickupReceipt,basis}'='carrier_signature'
            AND a#>>'{metadata,pickupReceipt,batchId}'=i.id)
        OR e.type='warehouse_received' AND (e."idempotencyKey"=encode(sha256(convert_to(
          concat(e."orderId",':warehouse-received:',r."idempotencyKey"),'UTF8')),'hex')
          OR intake.batches=1 AND r."idempotencyKey"=concat('order.inspection:',e."orderId",':return:',intake.batch)
            AND e."idempotencyKey"=encode(sha256(convert_to(
              concat(e."orderId",':warehouse-received:',intake.batch),'UTF8')),'hex')))
    ORDER BY r.id LIMIT 2`);
  const unavailable = (reason: string) => {
    const basis = { ...source, gaps: [...new Set([...source.gaps,reason])] };
    return dispatchCostBasis.parse({ ...basis, hash: requestFingerprint(basis) });
  };
  if (!rows.length) return source;
  if (rows.length !== 1) return unavailable("parcel_receipt_ambiguous");
  const row = rows[0], items = z.array(allocation).min(1).max(limit).safeParse(row.allocations).data;
  if (row.allocationOverflow || row.dispositionOverflow) return unavailable("parcel_contents_limit_exceeded");
  if (!items || !instant.safeParse(row.inspectedAt).success || !/^[a-f0-9]{64}$/u.test(row.requestHash)
    || new Set(items.map(item => item.id)).size !== items.length || items.some(item => item.orderId !== task.orderId)) return source;
  items.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const pickup = row.stage === "pickup";
  const goods: DispatchCostBasis["goods"] = [];
  let complete = true;
  if (pickup) {
    if (row.pickupLocationId !== source.locationId || row.orderStatus !== "renting"
      || Date.parse(row.actualStartAt ?? "") !== Date.parse(source.throughAt)) return source;
    for (const item of items) {
      const proof = item.metadata.pickupReceipt;
      if (!proof) { complete = false; continue; }
      if (item.status !== "picked_up" || proof.basis !== "carrier_signature" || proof.batchId !== row.inspectionId
        || proof.sourceAllocationId !== item.id || proof.orderLineId !== item.orderLineId || proof.quantity !== item.quantity
        || Date.parse(proof.pickedUpAt) !== Date.parse(source.throughAt) || proof.recordedAt !== row.inspectedAt
        || item.assetId && item.quantity !== 1) return unavailable("parcel_contents_conflict");
      goods.push({ key: JSON.stringify([task.orderId,item.id]), orderId: task.orderId, orderLineId: item.orderLineId,
        allocationId: item.id, itemGroupId: item.itemGroupId, assetId: item.assetId ?? null, quantity: item.quantity,
        locationId: source.locationId, loadedAt: source.startedAt, unloadedAt: source.throughAt });
    }
  } else {
    const received = z.array(disposition).min(1).max(limit).safeParse(row.dispositions).data;
    if (!received || (row.returnLocationId ?? row.pickupLocationId) !== source.locationId
      || new Set(received.map(item => item.id)).size !== received.length) return source;
    if (new Set(received.map(item => item.returnBatchKey)).size !== 1) return unavailable("parcel_contents_conflict");
    const allocations = new Map<string, typeof items[number]>();
    for (const item of items) {
      const reservationId = item.metadata.reservationId;
      if (!reservationId) { complete = false; continue; }
      const key = `${reservationId}:${item.id}`;
      if (allocations.has(key)) return unavailable("parcel_contents_conflict");
      allocations.set(key,item);
    }
    const matched = new Set<string>();
    for (const part of received) {
      // 处置键含原批次、原预占及原分配，不按同型号或时间相近挑选内容。
      const prefix = part.returnBatchKey + ":";
      const item = part.dedupeKey.startsWith(prefix) ? allocations.get(part.dedupeKey.slice(prefix.length)) : undefined;
      const proof = item?.metadata.pickupReceipt;
      if (item && !proof) { complete = false; continue; }
      const returned = item?.metadata.returnReceipt;
      if (!item || matched.has(item.id) || !proof || proof.orderLineId !== item.orderLineId || proof.quantity < item.quantity
        || Date.parse(proof.pickedUpAt) > Date.parse(source.startedAt) || part.quantity > item.quantity
        || part.itemGroupId !== item.itemGroupId || part.assetId !== (item.assetId ?? null) || part.locationId !== source.locationId
        || Date.parse(part.receivedAt) < Date.parse(source.throughAt) || Date.parse(part.createdAt) < Date.parse(part.receivedAt)
        || Date.parse(row.inspectedAt) > Date.parse(part.receivedAt)
        || returned && (returned.batchId !== part.returnBatchKey || returned.orderLineId !== item.orderLineId
          || returned.sourceAllocationId !== proof.sourceAllocationId || returned.quantity !== item.quantity
          || Date.parse(returned.returnedAt) !== Date.parse(source.startedAt))
        || item.id !== proof.sourceAllocationId && !returned
        || part.assetId && (part.quantity !== 1 || proof.sourceAllocationId !== item.id))
        return unavailable("parcel_contents_conflict");
      matched.add(item.id);
      if (part.quantity !== item.quantity) complete = false;
      goods.push({ key: JSON.stringify([task.orderId,item.id]), orderId: task.orderId, orderLineId: item.orderLineId,
        allocationId: item.id, itemGroupId: item.itemGroupId, assetId: item.assetId ?? null, quantity: part.quantity,
        locationId: source.locationId, loadedAt: source.startedAt, unloadedAt: source.throughAt });
    }
    if (row.orderStatus !== "settling" || matched.size !== items.length) complete = false;
  }
  if (!goods.length) return source;
  const assets = goods.filter(item => item.assetId);
  if (new Set(assets.map(item => item.assetId)).size !== assets.length) return unavailable("parcel_contents_conflict");
  // 只比对同一方向已冻结的清单。旧件仍由本次检查独立证明，缺项不能借起点清单补成实收。
  const direction = pickup ? "outbound" as const : "collection" as const;
  if (original) {
    const { contents } = original;
    const expected = new Map(contents.items.map(item => [item.allocationId, item]));
    if (contents.locationId !== source.locationId || contents.direction !== direction
      || complete && expected.size !== goods.length) return unavailable("parcel_contents_conflict");
    for (const item of goods) {
      const sent = item.allocationId && expected.get(item.allocationId);
      if (!sent || sent.orderLineId !== item.orderLineId || sent.itemGroupId !== item.itemGroupId || sent.assetId !== item.assetId
        || item.quantity > sent.quantity || complete && item.quantity !== sent.quantity) return unavailable("parcel_contents_conflict");
    }
  }
  goods.sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const parcelContents = { version: "carrier-handover-1" as const, direction,
    eventId: task.eventId, receiptId: row.receiptId, inspectionId: row.inspectionId, inspectedAt: row.inspectedAt, complete };
  const basis = { ...source, goods, parcelContents, gaps: complete ? [] : ["parcel_contents_partial"] };
  return dispatchCostBasis.parse({ ...basis, hash: requestFingerprint({ basis, requestHash: row.requestHash,
    items, dispositions: pickup ? undefined : row.dispositions }) });
}
