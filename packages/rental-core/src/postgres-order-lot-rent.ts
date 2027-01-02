/** 按原费用行和归还分配核批次，只使用有交接依据的完整映射，不按库存池或批号推断。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql, join } from "@prisma/client/runtime/library";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId } from "./asset-operating-profile";
import { assetPossession } from "./asset-possession";
import { shiftedCarrierDueAt } from "./carrier-shipment";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { apportionAssetRent } from "./order-asset-rent";
import { quantityRentInventory } from "./order-lot-rent-inventory";
import type { OrderRentBasis } from "./order-rent-basis";
import { LOT_RENT_METHOD, confirmedRentSchema, type LotRentPreview, type LotRentPreviewInput } from "./order-rent-confirmation";
import { decodePossessionJson, readCarrierPossessionEvents, returnBatchKey } from "./postgres-asset-possession";
import { requestFingerprint } from "./postgres-idempotency";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import { postgresUtc } from "./postgres-utc";

const invalid = () => new ConflictException("原费用行、领取和归还记录无法完整核对，请从原订单核实交接");
const mismatch = () => new ConflictException("请按每次归还的实物份额完整分配到同地点、同型号的有效批次");
const metadata = z.object({ reservationId: assetProfileId, locationId: assetProfileId.optional(), exchangeId: z.undefined(),
  pickupReceipt: allocationPickupReceiptSchema, returnReceipt: z.object({ batchId: returnBatchKey,
    returnedAt: z.string().datetime({ offset: true }), sourceAllocationId: assetProfileId, orderLineId: assetProfileId,
    quantity: z.number().int().positive() }).optional() });
const allocation = z.object({ id: assetProfileId, itemGroupId: assetProfileId, locationId: assetProfileId,
  quantity: z.number().int().positive().safe(), reservationQuantity: z.number().int().positive().safe(), metadata,
  receivedAt: z.date(), dispositionId: assetProfileId, returnBatchKey });
type Share = LotRentPreview["assets"][number];

/** 不同订单指认同一批次时，按实际领取到交回的半开区间核数量峰值，处置永久减量。 */
async function verifyCapacity(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  shares: Share[], capacity: Map<string, number>) {
  const ids = shares.map(s => s.lotId);
  const deltas = new Map(ids.map(id => [id, new Map<number, number>()]));
  const add = (id: string, at: number, delta: number) => {
    const times = deltas.get(id);
    if (times) times.set(at, (times.get(at) ?? 0) + delta);
  };
  const track = (share: Share) => {
    for (const part of share.slices) {
      add(share.lotId, Date.parse(part.pickedUpAt), part.quantity);
      add(share.lotId, Date.parse(part.returnedAt), -part.quantity);
    }
  };
  shares.forEach(track);
  const exits = await tx.$queryRaw<Array<{ lotId: string; quantity: number; handedOverAt: Date }>>(sql`
    SELECT "lotId",quantity,"handedOverAt" FROM rental_asset_exit_dispositions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "lotId" IN (${join(ids)}) LIMIT 10001`);
  if (exits.length > 10000) throw invalid();
  for (const row of exits) add(row.lotId, row.handedOverAt.getTime(), row.quantity);
  // 其他订单只在事务内部核量，金额、客户和交接信息不进入本单结果。
  const prior = await tx.$queryRaw<Array<{ orderId: string; quoteLine: number; body: unknown }>>(sql`
    SELECT r."orderId",r."quoteLine",CASE WHEN octet_length(r.body::text)<=262144 THEN r.body END AS body
    FROM rental_confirmed_rent r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r.body->>'method'=${LOT_RENT_METHOD} AND (${join(ids.map(id => sql`r.body->'assets' @>
        jsonb_build_array(jsonb_build_object('lotId',${id}::text))`), " OR ")}) LIMIT 501`);
  if (prior.length > 500) throw new ConflictException("同批次交接超过完整核对上限");
  for (const row of prior) {
    const record = confirmedRentSchema.safeParse(decodePossessionJson(row.body)).data;
    if (record?.method !== LOT_RENT_METHOD || record.orderId !== row.orderId || record.quoteLine !== row.quoteLine) throw invalid();
    record.assets.forEach(track);
  }
  for (const [id, times] of deltas) {
    let used = 0;
    for (const [, delta] of [...times].sort(([a],[b]) => a - b)) {
      used += delta;
      if (used < 0 || used > capacity.get(id)!) throw new ConflictException("同期交接数量超过原批次可核数量，请检查已确认分配和处置记录");
    }
  }
}

export async function previewLotRent<Tx extends RentalCoreFactTransaction>(tx: Tx, tenantId: string, workspaceId: string,
  basis: OrderRentBasis, input: LotRentPreviewInput, lots: RentalOperatingLotRepository<Tx>, lock: boolean): Promise<LotRentPreview> {
  const { quoteLine, lotMapping } = input, { orderId, quoteId, orderUpdatedAt, currency } = basis;
  const line = basis.groups.flatMap(group => group.lines).find(row => row.quoteLine === quoteLine);
  if (basis.status !== "available" || basis.lineLinkStatus !== "available" || !line?.originalOrderLineId || line.net === null) throw invalid();
  const orderRows = await tx.$queryRaw<Array<{ startAt: Date; endAt: Date; fulfillmentMode: string; actualRentalStartAt: Date | null;
    inventoryMode: string; requestLines: unknown; inventoryBasis: unknown }>>(sql`
    SELECT o."startAt",o."endAt",o."fulfillmentMode",o."actualRentalStartAt",l."inventoryMode",
      CASE WHEN octet_length(q.request::text)<=262144 THEN q.request->'lines' END AS "requestLines",
      CASE WHEN octet_length(q."inventoryBasis"::text)<=262144 THEN q."inventoryBasis" END AS "inventoryBasis" FROM rental_orders o
    JOIN rental_order_lines l ON l."orderId"=o.id AND l.id=${line.originalOrderLineId}
    JOIN rental_quotes q ON q.id=o."quoteId" AND q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId"
    WHERE o.id=${orderId} AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND q.id=${quoteId}
      AND o."updatedAt"=${postgresUtc(new Date(orderUpdatedAt))} AND lower(o.status::text) IN ('settling','completed')
      AND l."inventoryMode" IN ('quantity','bundle') AND l."cancelledQuantity"=0 AND l.quantity=${line.quantity} AND l."itemGroupId"=${line.itemGroupId}
      AND q.request->>'fulfillmentMode'=o."fulfillmentMode"::text
      AND (q.request->>'startAt')::timestamptz=(o."startAt" AT TIME ZONE 'UTC')
      AND (q.request->>'endAt')::timestamptz=(o."endAt" AT TIME ZONE 'UTC')`);
  if (orderRows.length !== 1) throw invalid();
  const [order] = orderRows;
  const inventory = quantityRentInventory(tenantId, workspaceId, quoteLine, { ...line, inventoryMode: order.inventoryMode },
    decodePossessionJson(order.requestLines), decodePossessionJson(order.inventoryBasis));
  if (!inventory) throw invalid();
  const pools = new Map(inventory.pools.map(pool => [pool.itemGroupId, pool]));
  const carrier = order.fulfillmentMode === "carrier_shipping";
  const events = carrier ? await readCarrierPossessionEvents(tx, tenantId, workspaceId, orderId) : [];
  const feeStartAt = (carrier ? order.actualRentalStartAt : order.startAt)?.toISOString();
  const scheduled = { startAt: order.startAt.toISOString(), endAt: order.endAt.toISOString(), fulfillmentMode: order.fulfillmentMode };
  const feeEndAt = carrier && feeStartAt ? shiftedCarrierDueAt(scheduled, feeStartAt) : scheduled.endAt;
  if (!events || !feeStartAt || !feeEndAt || !(Date.parse(feeStartAt) < Date.parse(feeEndAt))) throw invalid();
  const raw = await tx.$queryRaw<unknown[]>(sql`
    SELECT a.id,a."itemGroupId",a.quantity,r.quantity AS "reservationQuantity",r."locationId",
      CASE WHEN octet_length(a.metadata::text)<=16384 THEN a.metadata END AS metadata,
      d.id AS "dispositionId",d."receivedAt",d."returnBatchKey"
    FROM rental_allocations a LEFT JOIN rental_reservations r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r.id=a.metadata->>'reservationId' AND r."orderId"=a."orderId" AND r."orderLineId"=a."orderLineId"
      AND r."itemGroupId"=a."itemGroupId" AND r.status='released' AND r."releasedQuantity"=r.quantity
      AND a."assetId" IS NULL AND a.status='returned'
    LEFT JOIN rental_stock_dispositions d ON d."orderId"=a."orderId" AND d."tenantId"=r."tenantId" AND d."workspaceId"=r."workspaceId"
      AND d."itemGroupId"=a."itemGroupId" AND d."assetId" IS NULL AND d.quantity=a.quantity
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)
    WHERE a."orderId"=${orderId} AND a."orderLineId"=${line.originalOrderLineId}
      AND (a.status<>'released' OR a.metadata ? 'pickupReceipt' OR a.metadata ? 'returnReceipt') ORDER BY a.id LIMIT 401`);
  const parsed = z.array(allocation).min(1).max(400).safeParse(raw);
  if (!parsed.success) throw invalid();
  const rows = parsed.data, byId = new Map(rows.map(row => [row.id, row]));
  const quantities = new Map<string, number>(), pickups = new Map<string, number>(), reservations = new Map<string, number>();
  for (const row of rows) {
    quantities.set(row.itemGroupId, (quantities.get(row.itemGroupId) ?? 0) + row.quantity);
    const source = row.metadata.pickupReceipt.sourceAllocationId, reservation = row.metadata.reservationId;
    pickups.set(source, (pickups.get(source) ?? 0) + row.quantity);
    reservations.set(reservation, (reservations.get(reservation) ?? 0) + row.quantity);
  }
  if (byId.size !== rows.length || quantities.size !== pools.size
    || inventory.pools.some(pool => quantities.get(pool.itemGroupId) !== pool.quantity)) throw invalid();
  const portions = lotMapping.portions;
  const ids = [...new Set(portions.map(part => part.lotId))].sort();
  if (portions.some(part => !byId.has(part.allocationId))) throw mismatch();
  const shares = new Map<string, Share>(), capacity = new Map<string, number>();
  const sources = await lots.rentSources(tx, tenantId, ids, lock, true);
  for (const id of ids) {
    const record = sources.get(id)!;
    if (record.currency !== currency || pools.get(record.itemGroupId)?.unit !== record.unit) throw mismatch();
    capacity.set(id, record.quantity);
    shares.set(id, { lotId: id, assetId: "lot:" + id, assetNo: null, lotRevision: record.revision,
      slices: [], weightMillis: 0, amount: 0, roundingCent: 0 });
  }
  const byAllocation = new Map<string, typeof portions>();
  for (const part of portions) {
    const assigned = byAllocation.get(part.allocationId) ?? [];
    assigned.push(part);
    byAllocation.set(part.allocationId, assigned);
  }
  for (const row of rows) {
    const { pickupReceipt: pickup, returnReceipt: receipt } = row.metadata;
    const origin = byId.get(pickup.sourceAllocationId);
    if (!origin || !isDeepStrictEqual(origin.metadata.pickupReceipt, pickup) || pickup.orderLineId !== line.originalOrderLineId
      || pickup.basis === "exchange" || origin.itemGroupId !== row.itemGroupId || origin.metadata.reservationId !== row.metadata.reservationId
      || row.metadata.locationId && row.metadata.locationId !== row.locationId
      || pickups.get(origin.id) !== pickup.quantity || reservations.get(row.metadata.reservationId) !== row.reservationQuantity
      || receipt && (receipt.quantity !== row.quantity || receipt.orderLineId !== pickup.orderLineId || receipt.batchId !== row.returnBatchKey
        || Date.parse(receipt.returnedAt) > row.receivedAt.getTime()) || !receipt && row.id !== origin.id) throw invalid();
    const span = assetPossession({ id: origin.id, status: "returned", current: true, exchangeId: null, pickupReceipt: pickup,
      returnReceipt: receipt ?? { sourceAllocationId: origin.id, batchId: row.dispositionId, returnedAt: row.receivedAt.toISOString() } },
    carrier ? { orderStartAt: feeStartAt, events } : undefined);
    if (span.status !== "closed") throw invalid();
    const start = Math.max(Date.parse(span.startAt),Date.parse(feeStartAt)), end = Math.min(Date.parse(span.endAt),Date.parse(feeEndAt));
    if (end <= start) throw new ConflictException("实际交接与原计租区间没有重叠，不能按时长推算租金归属");
    const assigned = byAllocation.get(row.id) ?? [];
    if (assigned.reduce((sum,p) => sum + p.quantity,0) !== row.quantity) throw mismatch();
    for (const part of assigned) {
      const lot = sources.get(part.lotId)!, share = shares.get(part.lotId)!;
      if (part.revision !== lot.revision || lot.itemGroupId !== row.itemGroupId || lot.locationId !== row.locationId
        || Date.parse(lot.effectiveFrom) > Date.parse(span.startAt)
        || lot.effectiveTo && Date.parse(lot.effectiveTo) < Date.parse(span.endAt)) throw mismatch();
      share.weightMillis += (end - start) * part.quantity;
      if (!Number.isSafeInteger(share.weightMillis)) throw invalid();
      const disposition = !receipt && span.endSource.kind !== "carrier_handoff";
      share.slices.push({ allocationId: row.id, pickupBatchId: pickup.batchId, quantity: part.quantity,
        pickedUpAt: span.startAt, returnedAt: span.endAt, startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(),
        returnKind: disposition ? "return_disposition" : span.endSource.kind, returnId: disposition ? row.dispositionId : span.endSource.id });
    }
  }
  const assets = [...shares.values()];
  await verifyCapacity(tx, tenantId, workspaceId, assets, capacity);
  const split = apportionAssetRent(line.net, assets);
  if (!split) throw invalid();
  for (const share of assets) Object.assign(share, split.get(share.assetId));
  const preview = { quoteLine, method: LOT_RENT_METHOD, lotEvidence: lotMapping.evidence, amount: line.net, feeStartAt, feeEndAt, assets } as const;
  return { ...preview, previewToken: requestFingerprint({ tenantId, workspaceId, orderId, orderUpdatedAt, quoteId, currency,
    inventory: inventory.version, line, preview }) };
}
