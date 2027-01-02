/** 运输原分配沿本趟仓库收据追到实收拆行。数量批次须与原租金确认的组成、领取和交回逐份相符。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { assetPossession } from "./asset-possession";
import { quantityRentInventory } from "./order-lot-rent-inventory";
import { confirmedRentSchema, LOT_RENT_METHOD, type LotRentPreview } from "./order-rent-confirmation";
import { decodePossessionJson, returnBatchKey } from "./postgres-asset-possession";
import { carrierEvidence, warehouseReceipt, type Shipment } from "./postgres-asset-utilization-possession";
import { dispatchReturnCargo, dispatchWarehouseChecks, loadDispatchManifest } from "./postgres-dispatch-execution";
import { verifyDispatchHandover, type DispatchReturnAllocation } from "./postgres-dispatch-handover";
import { dispatchMetadata } from "./postgres-dispatch-source";
import { backhaulIncident, dispatchHandovers, readDispatchRoute } from "./postgres-dispatch-storage";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";
import type { DispatchCostBasis } from "./transport-dispatch-costs";

export async function dispatchCostReturnAllocations(tx: DispatchTx, actor: DispatchActor, source: DispatchCostBasis) {
  const result = new Map<string, DispatchReturnAllocation>();
  if (source.task.kind !== "route" || !source.goods.some(row => !row.assetId)) return result;
  // 费用可以先于仓库验收登记。只找同一派单修订已经形成的原回仓，后续重新派单不构成本趟依据。
  const [ended] = await tx.$queryRaw<{ revision: number }[]>(sql`SELECT r.revision FROM rental_dispatch_routes p
    JOIN rental_dispatch_routes r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
      AND r."routeId"=p."routeId" AND r."planRevision"=p."planRevision" AND r.revision>=p.revision
    WHERE p."tenantId"=${actor.tenantId} AND p."workspaceId"=${actor.workspaceId}
      AND p."routeId"=${source.task.routeId} AND p.revision=${source.task.revision}
      AND EXISTS (SELECT 1 FROM rental_dispatch_stops s WHERE s."tenantId"=p."tenantId" AND s."workspaceId"=p."workspaceId"
        AND s."routeId"=p."routeId" AND s."planRevision"=p."planRevision" AND s.direction='collection')
      AND r.body#>>'{command,action}' IN ('warehouse','receive_return')
    ORDER BY r.revision DESC LIMIT 1`);
  if (!ended) return result;
  const route = await readDispatchRoute(tx, actor, source.task.routeId, ended.revision);
  if (!route || !["completed", "cancelled"].includes(route.state)
    || route.command.action !== "warehouse" && route.command.action !== "receive_return")
    throw new ConflictException("原运输回仓修订或当前读取范围已变化");
  const command = route.command, manifest = loadDispatchManifest(route);
  const requested = new Set(source.goods.filter(row => !row.assetId).map(row => JSON.stringify([row.orderId, row.allocationId])));
  if (!manifest.some((entry, index) => route.plan.stops[index].source.direction === "collection"
    && entry.items.some(row => requested.has(JSON.stringify([entry.orderId, row.allocationId]))))) return result;
  const handovers = await dispatchHandovers(tx, actor, route);
  const affected = command.action === "receive_return"
    ? dispatchReturnCargo(route, manifest, await backhaulIncident(tx, actor, route)).affected : undefined;
  const returns: DispatchReturnAllocation[] = [];
  const receipts = await verifyDispatchHandover(tx, actor, "return", route.plan.locationId,
    dispatchWarehouseChecks(route, manifest, command, handovers, affected), returns);
  if (!isDeepStrictEqual(receipts, route.originReceipts)) throw new ConflictException("运输回仓原收据与实际归还依据不一致");
  for (const row of returns) {
    if (row.sourceAllocationId === row.allocationId && row.quantity === row.pickupQuantity) continue;
    const key = JSON.stringify([row.orderId, row.sourceAllocationId]);
    if (result.has(key)) throw new ConflictException("同一运输原分配有多份冲突的回仓份额");
    result.set(key, row);
  }
  return result;
}

// 拆行沿用原费用摘要中的分配字段。实收及预占核对资料只用于复验，不改变旧凭证指纹。
const quantity = z.number().int().positive().safe();
const allocation = z.object({ id: assetProfileId, orderLineId: assetProfileId, itemGroupId: assetProfileId,
  assetId: z.null(), status: z.literal("returned"), quantity,
  metadata: dispatchMetadata.pick({ reservationId: true, pickupReceipt: true, returnReceipt: true })
    .required({ reservationId: true, pickupReceipt: true }) });
const returnedRows = z.array(z.object({ allocation, reservationQuantity: quantity, dispositionId: assetProfileId,
  returnBatchKey, receivedAt: z.string().datetime() })).min(1).max(400);
type ConfirmedLine = {
  orderId: string; orderLineId: string; quoteLine: number; quoteId: string; fulfillmentLocationId: string;
  carrier: boolean; actualRentalStartAt: Date | null; body: unknown; line: unknown;
  requestLines: unknown; inventoryBasis: unknown; allocations: unknown;
};
type Portion = { lotId: string; revision: number; slice: LotRentPreview["assets"][number]["slices"][number] };

function verifiedLine(actor: DispatchActor, row: ConfirmedLine, currency: string, shipment?: Shipment) {
  const record = confirmedRentSchema.safeParse(decodePossessionJson(row.body)).data;
  if (record?.method !== LOT_RENT_METHOD || record.orderId !== row.orderId || record.quoteLine !== row.quoteLine
    || record.quoteId !== row.quoteId || record.orderLineId !== row.orderLineId || record.currency !== currency) return;
  const inventory = quantityRentInventory(actor.tenantId, actor.workspaceId, row.quoteLine, decodePossessionJson(row.line),
    decodePossessionJson(row.requestLines), decodePossessionJson(row.inventoryBasis));
  const rows = returnedRows.safeParse(decodePossessionJson(row.allocations)).data;
  if (!inventory || !rows) return;
  const byId = new Map(rows.map(part => [part.allocation.id, part]));
  const portions = new Map<string, Portion[]>();
  for (const asset of record.assets) {
    // 一次只运了套装的一部分，也须确认同一批次的其余原份额没有指向另一个型号。
    let itemGroupId: string | undefined;
    for (const slice of asset.slices) {
      const part = byId.get(slice.allocationId);
      if (!part || itemGroupId && part.allocation.itemGroupId !== itemGroupId) return;
      itemGroupId = part.allocation.itemGroupId;
      const shares = portions.get(slice.allocationId) ?? [];
      shares.push({ lotId: asset.lotId, revision: asset.lotRevision, slice });
      portions.set(slice.allocationId, shares);
    }
  }
  if (byId.size !== rows.length || byId.size !== portions.size) return;
  const byPickup = new Map<string, typeof rows>();
  const byReservation = new Map<string, number>(), byGroup = new Map<string, number>();
  const recordedAt = Date.parse(record.recordedAt);
  for (const part of rows) {
    const item = part.allocation;
    const { reservationId, pickupReceipt: pickup, returnReceipt: returned } = item.metadata;
    const origin = byId.get(pickup.sourceAllocationId)?.allocation;
    const shares = portions.get(item.id);
    if (!origin || !shares || item.orderLineId !== row.orderLineId || pickup.orderLineId !== item.orderLineId
      || origin.itemGroupId !== item.itemGroupId || origin.metadata.reservationId !== reservationId
      || pickup.basis === "exchange" || !isDeepStrictEqual(origin.metadata.pickupReceipt, pickup)
      || shares.reduce((sum, share) => sum + share.slice.quantity, 0) !== item.quantity) return;
    const received = new Date(part.receivedAt);
    if (received.getTime() > recordedAt || !returned && origin.id !== item.id
      || returned && (returned.orderLineId !== item.orderLineId || returned.quantity !== item.quantity
        || returned.batchId !== part.returnBatchKey || Date.parse(returned.returnedAt) > received.getTime())) return;
    // 客户交寄是占有终点，仓收只证实物回库。没有分批收据的整单归还沿原处置号。
    if (row.carrier && warehouseReceipt(shipment, row.actualRentalStartAt, received) === undefined) return;
    const span = assetPossession({ id: origin.id, status: "returned", current: true, exchangeId: null,
      pickupReceipt: pickup, returnReceipt: returned ?? { sourceAllocationId: origin.id,
        batchId: part.dispositionId, returnedAt: part.receivedAt } },
    row.carrier ? { orderStartAt: row.actualRentalStartAt?.toISOString() ?? null, events: shipment?.events ?? [] } : undefined);
    if (span.status !== "closed") return;
    const kind = !returned && !row.carrier ? "return_disposition" : span.endSource.kind;
    if (shares.some(({ slice }) => slice.pickupBatchId !== pickup.batchId || slice.returnKind !== kind
      || slice.returnId !== span.endSource.id || Date.parse(slice.pickedUpAt) !== Date.parse(span.startAt)
      || Date.parse(slice.returnedAt) !== Date.parse(span.endAt))) return;
    const receivedParts = byPickup.get(origin.id) ?? [];
    receivedParts.push(part);
    byPickup.set(origin.id, receivedParts);
    byReservation.set(reservationId, (byReservation.get(reservationId) ?? 0) + item.quantity);
    byGroup.set(item.itemGroupId, (byGroup.get(item.itemGroupId) ?? 0) + item.quantity);
  }
  if (byGroup.size !== inventory.pools.length || inventory.pools.some(pool => byGroup.get(pool.itemGroupId) !== pool.quantity)
    || rows.some(part => byReservation.get(part.allocation.metadata.reservationId) !== part.reservationQuantity)) return;
  for (const parts of byPickup.values()) {
    if (parts.reduce((sum, part) => sum + part.allocation.quantity, 0) !== parts[0].allocation.metadata.pickupReceipt.quantity) return;
  }
  return { orderId: row.orderId, orderLineId: row.orderLineId, pickupLocationId: row.fulfillmentLocationId,
    units: new Map(inventory.pools.map(pool => [pool.itemGroupId, pool.unit])), byId, byPickup, portions };
}

/** 每批只取已获权运输任务中的原行。套装按冻结必选件分池，父行数量不再进入实物分母。 */
export async function dispatchCostLotAllocations(tx: DispatchTx, actor: DispatchActor, currency: string,
  requested: Pick<DispatchCostBasis["goods"][number], "orderId" | "orderLineId">[]) {
  const rows = await tx.$queryRaw<ConfirmedLine[]>(sql`
    SELECT r."quoteLine",r."orderId",q.id AS "quoteId",l.id AS "orderLineId",o."fulfillmentLocationId",
      o."fulfillmentMode"='carrier_shipping' AS carrier,o."actualRentalStartAt",
      CASE WHEN octet_length(r.body::text)<=262144 THEN r.body END AS body,
      jsonb_build_object('itemGroupId',l."itemGroupId",'inventoryMode',l."inventoryMode",'quantity',l.quantity) AS line,
      CASE WHEN octet_length(q.request::text)<=262144 THEN q.request->'lines' END AS "requestLines",
      CASE WHEN octet_length(q."inventoryBasis"::text)<=262144 THEN q."inventoryBasis" END AS "inventoryBasis",
      (SELECT jsonb_agg(part) FROM (
        SELECT jsonb_build_object('id',a.id,'orderLineId',a."orderLineId",'itemGroupId',a."itemGroupId",'assetId',a."assetId",
          'status',a.status,'quantity',a.quantity,'metadata',CASE WHEN octet_length(a.metadata::text)<=16384 THEN a.metadata END) AS allocation,
          h.quantity AS "reservationQuantity",d.id AS "dispositionId",d."returnBatchKey",
          to_char(d."receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "receivedAt"
        FROM rental_allocations a LEFT JOIN rental_reservations h ON h.id=a.metadata->>'reservationId'
          AND h."tenantId"=o."tenantId" AND h."workspaceId"=o."workspaceId" AND h."orderId"=o.id AND h."orderLineId"=l.id
          AND h."itemGroupId"=a."itemGroupId" AND h."locationId"=o."fulfillmentLocationId" AND NOT (a.metadata ? 'exchangeId')
          AND (a.metadata->>'locationId' IS NULL OR a.metadata->>'locationId'=h."locationId")
          AND h.status='released' AND h."releasedQuantity"=h.quantity
        LEFT JOIN rental_stock_dispositions d ON d."tenantId"=h."tenantId" AND d."workspaceId"=h."workspaceId" AND d."orderId"=o.id
          AND d."itemGroupId"=a."itemGroupId" AND d."assetId" IS NULL AND d.quantity=a.quantity
          AND d."locationId"=coalesce(o."returnLocationId",o."fulfillmentLocationId") AND d."receivedAt"<=d."createdAt"
          AND d."dedupeKey"=concat(d."returnBatchKey",':',h.id,':',a.id)
        WHERE a."orderId"=o.id AND a."orderLineId"=l.id
          AND (a.status<>'released' OR a.metadata ? 'pickupReceipt' OR a.metadata ? 'returnReceipt') ORDER BY a.id LIMIT 401
      ) part) AS allocations
    FROM jsonb_to_recordset(${JSON.stringify(requested)}::jsonb) w("orderId" text,"orderLineId" text)
    JOIN rental_confirmed_rent r ON r."orderId"=w."orderId" AND r.body->>'orderLineId'=w."orderLineId"
    JOIN rental_orders o ON o.id=r."orderId" AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
    JOIN rental_order_lines l ON l."orderId"=o.id AND l.id=w."orderLineId" AND l."inventoryMode" IN ('quantity','bundle')
      AND l."cancelledQuantity"=0 AND jsonb_path_query_array(o."chargeLines", '$[*] ? (@.type == "rental")')->(r."quoteLine"-1)->>'originalOrderLineId'=l.id
    WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} AND r.body->>'method'=${LOT_RENT_METHOD}
    ORDER BY r."orderId",r."quoteLine"`);
  const shipments = await carrierEvidence(tx, actor, rows.filter(row => row.carrier).map(row => row.orderId), Date.now());
  return rows.flatMap(row => verifiedLine(actor, row, currency, shipments.get(row.orderId)) ?? []);
}
