/** 未归集缺口沿原领取和工单业务时点取证，同池证据在一批目标内共享。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AccountingScope } from "./postgres-asset-accounting-sources";
import { accountingGapSource, type AccountingGapEvidence, type AccountingGapSource } from "./asset-accounting-gaps";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { WorkCostSource } from "./work-order-costs";
import { lotWorkOrigins, type LotWorkOrigin } from "./postgres-asset-lot-work";
import { LOT_RENT_METHOD } from "./order-rent-confirmation";
import { requestFingerprint } from "./postgres-idempotency";
import { decodePossessionJson } from "./postgres-asset-possession";
import { assetPossession, type CarrierPossessionEvent } from "./asset-possession";
import { assetProfileId } from "./asset-operating-profile";

type Scope = Pick<AccountingScope, "tenantId" | "workspaceId" | "zone">;
export type GapPool = { group: string; location: string };
export const gapPoolKey = ({ group, location }: GapPool) => JSON.stringify([group, location]);
const iso = (value: Date | null) => value && Number.isFinite(value.getTime()) ? value.toISOString() : null;
function revision(row: object) {
  return requestFingerprint(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Date ? iso(value) : value])));
}
function lastRecorded(values: Array<string | null>) {
  if (values.some(value => value === null || !Number.isFinite(Date.parse(value)))) return null;
  return values.reduce<string | null>((last, value) => last === null || Date.parse(value!) > Date.parse(last) ? value : last, null);
}

interface WorkRow {
  id: string; group: string; location: string; assetId: string | null; quantity: number; workNo: string; type: string; status: string;
  startedAt: Date | null; reviewedAt: Date | null; reviewedBy: string | null; createdAt: Date; updatedAt: Date;
  costId: string | null; costRevision: number | null; costStatus: string | null; costSource: unknown;
  costRecordedAt: string | null; serviceFrom: string | null; serviceTo: string | null; costMatches: boolean | null;
}
function workEvidence(row: WorkRow): AccountingGapEvidence {
  const registrations = [iso(row.startedAt), iso(row.reviewedAt), row.costRecordedAt].filter((at): at is string => at !== null);
  const result: AccountingGapEvidence = { id: row.id, revision: revision(row), from: null, until: null,
    registrations,
    recordedAt: lastRecorded([iso(row.createdAt), ...(row.startedAt ? [iso(row.startedAt)] : []),
      ...(row.reviewedAt ? [iso(row.reviewedAt)] : []), ...(row.costId ? [row.costRecordedAt] : [])]) };
  const ended = row.status === "completed" || row.status === "cancelled";
  let from = iso(row.startedAt), until = ended ? iso(row.reviewedAt) : null;
  if (row.costId) {
    const parsed = WorkCostSource.safeParse(decodePossessionJson(row.costSource));
    const service = Number.isFinite(Date.parse(row.serviceFrom ?? "")) && Number.isFinite(Date.parse(row.serviceTo ?? ""))
      && Date.parse(row.serviceFrom!) <= Date.parse(row.serviceTo!) && Date.parse(row.serviceTo!) <= Date.parse(row.costRecordedAt ?? "");
    if (!parsed.success || !row.costMatches || !service) return result;
    const source = parsed.data;
    if (source.workOrderId !== row.id || source.workNo !== row.workNo || source.type !== row.type || source.assetId !== row.assetId
      || source.itemGroupId !== row.group || source.locationId !== row.location || source.quantity !== row.quantity
      || source.reviewedAt !== iso(row.reviewedAt) || source.reviewedBy !== row.reviewedBy
      || Date.parse(source.updatedAt) > Date.parse(row.costRecordedAt ?? "")) return result;
    if (row.costStatus === "confirmed") { from = row.serviceFrom; until = row.serviceTo; }
    else {
      // 未确认的分类只能扩大待核范围，实际工单起点仍取原开始事实。
      if (from && Date.parse(row.serviceFrom!) < Date.parse(from)) from = row.serviceFrom;
      if (until && Date.parse(row.serviceTo!) > Date.parse(until)) until = row.serviceTo;
    }
  }
  if (!from || ended && (!until || !row.reviewedBy) || until && Date.parse(until) < Date.parse(from)) return result;
  if (row.startedAt && row.createdAt.getTime() > row.startedAt.getTime()
    || row.reviewedAt && row.startedAt && row.reviewedAt.getTime() < row.startedAt.getTime()) return result;
  return { ...result, from, until };
}

async function readWorks(tx: RentalCoreFactTransaction, scope: Scope, selected: { ids: readonly string[] } | { pools: readonly GapPool[] }) {
  const { tenantId, workspaceId } = scope;
  const join = "pools" in selected ? sql`JOIN jsonb_to_recordset(CAST(${JSON.stringify(selected.pools)} AS JSONB))
    AS requested("group" text,location text) ON requested."group"=w."itemGroupId" AND requested.location=w."locationId"` : sql``;
  const filter = "ids" in selected ? sql`w.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(selected.ids)} AS JSONB)))`
    : sql`w."assetId" IS NULL AND (w."reviewedAt" IS NOT NULL OR c.id IS NOT NULL)`;
  return tx.$queryRaw<WorkRow[]>(sql`SELECT w.id,w."itemGroupId" AS "group",w."locationId" AS location,w."assetId",w.quantity,w."workNo",w.type,w.status,
    w."startedAt",w."reviewedAt",w."reviewedBy",w."createdAt",w."updatedAt",c.id AS "costId",c.revision AS "costRevision",c.status AS "costStatus",
    c.body->'source' AS "costSource",c.body->>'recordedAt' AS "costRecordedAt",
    c.body#>>'{fields,classification,serviceFrom}' AS "serviceFrom",c.body#>>'{fields,classification,serviceTo}' AS "serviceTo",
    (c.body->>'id'=c.id AND c.body->>'tenantId'=c."tenantId" AND c.body->>'workspaceId'=c."workspaceId"
      AND c.body->'revision'=to_jsonb(c.revision) AND c.body->>'status'=c.status) AS "costMatches"
    FROM rental_work_orders w ${join} LEFT JOIN rental_work_order_costs c
      ON c."tenantId"=w."tenantId" AND c."workspaceId"=w."workspaceId" AND c.id=w.id
    WHERE w."tenantId"=${tenantId} AND w."workspaceId"=${workspaceId} AND ${filter} ORDER BY w.id`);
}

/** 单件仍先经原成本读口核权。这里只为其已返回待核的工单补时间依据。 */
export async function pendingWorkGapEvidence(tx: RentalCoreFactTransaction, scope: Scope, ids: readonly string[]) {
  const result = new Map<string, AccountingGapEvidence>();
  if (!ids.length) return result;
  const rows = await readWorks(tx, scope, { ids });
  const wanted = new Set(ids);
  for (const row of rows) {
    if (!wanted.has(row.id) || result.has(row.id)) throw new ServiceUnavailableException("工单缺口原身份无法核对");
    result.set(row.id, workEvidence(row));
  }
  if (result.size !== wanted.size) throw new ServiceUnavailableException("工单缺口原件不完整");
  return result;
}

interface DeliveryRow {
  id: string; orderId: string; orderLineId: string; group: string; location: string; quantity: number; status: string;
  assetId: string | null;
  pickup: unknown; originPickup: unknown; originId: string | null; pickedQuantity: bigint; reservationId: string | null;
  lineId: string | null; originReservationId: string | null; reservationQuantity: number | null;
  originalReservationId: string | null; metadataLocation: string | null; updatedAt: Date; orderUpdatedAt: Date;
  inspectedAt: Date | null; exchangedAt: Date | null; exchangeMatches: boolean | null;
  dispositionId: string | null; receivedAt: Date | null; receivedRecordedAt: Date | null; returnInspectionId: string | null;
  inspectionId: string | null;
  returned: unknown; returnBatchKey: string | null; fulfillmentMode: string; actualRentalStartAt: Date | null;
}
const returnedReceipt = z.object({ batchId: z.string().min(1).max(191), returnedAt: z.string().datetime({ offset: true }),
  sourceAllocationId: assetProfileId, orderLineId: assetProfileId, quantity: z.number().int().positive() });
interface CarrierEvidence { events: CarrierPossessionEvent[]; recordedAt: string | null; registrations: string[]; revision: string }
async function carrierGapEvidence(tx: RentalCoreFactTransaction, scope: Scope, value: string[]) {
  const ids = [...new Set(value)], groups = new Map<string, Array<{ id: string; type: CarrierPossessionEvent["type"]; at: Date; registered: Date; evidence: unknown }>>();
  if (!ids.length) return new Map<string, CarrierEvidence>();
  const rows = await tx.$queryRaw<Array<{ orderId: string; id: string; type: CarrierPossessionEvent["type"]; at: Date; registered: Date; evidence: unknown }>>(sql`
    SELECT "orderId",id,type,"occurredAt" AS at,"createdAt" AS registered,
      CASE WHEN octet_length("evidenceFileAssetIds"::text)<=16384 THEN "evidenceFileAssetIds" END AS evidence
    FROM rental_carrier_shipment_events WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "orderId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))
      AND type IN ('customer_signed','customer_handoff') ORDER BY "orderId","occurredAt",id`);
  for (const row of rows) {
    const events = groups.get(row.orderId) ?? [];
    events.push(row);
    groups.set(row.orderId, events);
  }
  const proof = z.array(assetProfileId).min(1).max(50);
  return new Map(ids.map(id => {
    const rows = groups.get(id) ?? [];
    return [id, { recordedAt: lastRecorded(rows.map(row => iso(row.registered))),
      registrations: rows.flatMap(row => iso(row.registered) ?? []), revision: requestFingerprint(rows.map(row => revision(row))),
      events: rows.map(row => ({ id: row.id, type: row.type, at: iso(row.at) ?? "",
        verified: row.at.getTime() <= row.registered.getTime() && proof.safeParse(decodePossessionJson(row.evidence)).success })) }];
  }));
}
function deliveryEvidence(row: DeliveryRow, carrier?: CarrierEvidence): AccountingGapEvidence {
  const result: AccountingGapEvidence = { id: row.id, revision: revision({ ...row, pickedQuantity: String(row.pickedQuantity) }),
    from: null, until: null, recordedAt: null };
  if (carrier) result.revision = requestFingerprint([result.revision, carrier.revision]);
  const parsed = allocationPickupReceiptSchema.safeParse(decodePossessionJson(row.pickup));
  const original = allocationPickupReceiptSchema.safeParse(decodePossessionJson(row.originPickup));
  if (!parsed.success || !original.success || !isDeepStrictEqual(parsed.data, original.data)) return result;
  const pickup = parsed.data;
  if (row.reservationId === null || row.reservationQuantity === null || row.lineId !== row.orderLineId
    || pickup.orderLineId !== row.orderLineId || pickup.sourceAllocationId !== row.originId
    || !Number.isSafeInteger(Number(row.pickedQuantity)) || pickup.quantity !== Number(row.pickedQuantity)
    || row.originReservationId !== row.reservationId || pickup.quantity > row.reservationQuantity
    || row.quantity <= 0 || row.quantity > pickup.quantity || row.originalReservationId !== row.reservationId
    || row.assetId !== null && (row.quantity !== 1 || row.id !== row.originId)
    || row.metadataLocation && row.metadataLocation !== row.location
    || (pickup.basis === "inspection" || pickup.basis === "carrier_signature") && iso(row.inspectedAt) !== pickup.recordedAt
    || pickup.basis === "exchange" && (!row.exchangeMatches || iso(row.exchangedAt) !== pickup.pickedUpAt)) return result;
  const registrations = [pickup.recordedAt, ...(carrier?.registrations ?? [])];
  let receipt: { sourceAllocationId: string; batchId: string; returnedAt: string } | null = null, recordedAt: string | null = pickup.recordedAt;
  if (row.status === "returned" && row.dispositionId && row.receivedAt && row.receivedRecordedAt
    && (row.inspectionId === null || row.returnInspectionId === row.inspectionId)) {
    const until = iso(row.receivedAt);
    const registered = iso(row.receivedRecordedAt);
    if (!until || Date.parse(until) < Date.parse(pickup.pickedUpAt) || !registered || Date.parse(until) > Date.parse(registered)) return result;
    const returned = returnedReceipt.safeParse(decodePossessionJson(row.returned));
    if (row.returned !== null && !returned.success) return result;
    if (returned.success) {
      if (returned.data.sourceAllocationId !== row.originId || returned.data.orderLineId !== row.orderLineId
        || returned.data.quantity !== row.quantity || returned.data.batchId !== row.returnBatchKey || Date.parse(returned.data.returnedAt) > Date.parse(until)) return result;
      receipt = returned.data;
    } else if (row.id === row.originId) receipt = { sourceAllocationId: row.originId, batchId: row.dispositionId, returnedAt: until };
    recordedAt = lastRecorded([recordedAt, registered]);
    registrations.push(registered);
  }
  const span = assetPossession({ id: row.originId!, status: row.status, current: true, exchangeId: null, pickupReceipt: pickup, returnReceipt: receipt },
    row.fulfillmentMode === "carrier_shipping" ? { orderStartAt: iso(row.actualRentalStartAt), events: carrier?.events ?? [] } : undefined);
  if (span.status === "missing" && row.status === "returned" && !receipt && row.fulfillmentMode !== "carrier_shipping")
    return { ...result, from: pickup.pickedUpAt, until: null, recordedAt, registrations };
  if (span.status !== "open" && span.status !== "closed") return result;
  if (carrier) recordedAt = lastRecorded([recordedAt, carrier.recordedAt]);
  return { ...result, from: span.startAt, until: span.endAt, recordedAt, registrations };
}

async function deliveryRows(tx: RentalCoreFactTransaction, scope: Scope, selection: { pools: readonly GapPool[] } | { ids: readonly string[] }) {
  const { tenantId, workspaceId } = scope;
  const serial = "ids" in selection;
  const selected = serial ? sql`a."assetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(selection.ids)} AS JSONB)))`
    : sql`a."assetId" IS NULL AND m."orderId" IS NULL AND a."itemGroupId" IN (
        SELECT value->>'group' FROM jsonb_array_elements(CAST(${JSON.stringify(selection.pools)} AS JSONB)))`;
  const pool = serial ? sql`` : sql`JOIN jsonb_to_recordset(CAST(${JSON.stringify(selection.pools)} AS JSONB)) AS requested("group" text,location text)
    ON requested."group"=a."itemGroupId" AND (r.id IS NULL OR requested.location=r."locationId")`;
  const location = serial ? sql`coalesce(r."locationId",a."fulfillmentLocationId")` : sql`requested.location`;
  const rows = await tx.$queryRaw<DeliveryRow[]>(sql`WITH mapped AS MATERIALIZED (
      SELECT DISTINCT "orderId",body->>'orderLineId' AS "orderLineId" FROM rental_confirmed_rent
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND body->>'method'=${LOT_RENT_METHOD}
    ), picked AS MATERIALIZED (
      SELECT a.*,o."updatedAt" AS "orderUpdatedAt",o."fulfillmentMode",o."fulfillmentLocationId",o."actualRentalStartAt",sum(a.quantity) OVER (PARTITION BY a."orderId",a."orderLineId",
        coalesce(a.metadata#>>'{pickupReceipt,sourceAllocationId}',a.id))::bigint AS "pickedQuantity"
      FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
      LEFT JOIN mapped m ON m."orderId"=a."orderId" AND m."orderLineId"=a."orderLineId"
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
        AND ${selected} AND a.status IN ('picked_up','returned')
    ) SELECT a.id,a."orderId",a."orderLineId",a."assetId",a."itemGroupId" AS "group",${location} AS location,a.quantity,a.status,
      a.metadata->'pickupReceipt' AS pickup,origin.metadata->'pickupReceipt' AS "originPickup",origin.id AS "originId",a."pickedQuantity",
      line.id AS "lineId",r.id AS "reservationId",r.quantity AS "reservationQuantity",origin.metadata->>'reservationId' AS "originReservationId",
      a.metadata->>'reservationId' AS "originalReservationId",a.metadata->>'locationId' AS "metadataLocation",
      a."updatedAt",a."orderUpdatedAt",a."fulfillmentMode",a."actualRentalStartAt",a.metadata->'returnReceipt' AS returned,
      inspection."createdAt" AS "inspectedAt",incoming."appliedAt" AS "exchangedAt",
      (incoming."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object('id',origin.id,'orderLineId',a."orderLineId",
        'itemGroupId',a."itemGroupId",'status','picked_up','metadata',jsonb_build_object('pickupReceipt',a.metadata->'pickupReceipt')))) AS "exchangeMatches",
      d.id AS "dispositionId",d."receivedAt",d."createdAt" AS "receivedRecordedAt",d."returnBatchKey",d."inspectionId",received.id AS "returnInspectionId"
    FROM picked a LEFT JOIN rental_reservations r ON r."orderId"=a."orderId" AND r."orderLineId"=a."orderLineId"
      AND r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    ${pool}
    LEFT JOIN rental_order_lines line ON line.id=a."orderLineId" AND line."orderId"=a."orderId"
      AND line."itemGroupId"=a."itemGroupId" AND line."inventoryMode"=${serial ? sql`'serialized'` : sql`'quantity'`}
    LEFT JOIN rental_allocations origin ON origin.id=a.metadata#>>'{pickupReceipt,sourceAllocationId}'
      AND origin."orderId"=a."orderId" AND origin."orderLineId"=a."orderLineId" AND origin."itemGroupId"=a."itemGroupId"
      AND origin."assetId" IS NOT DISTINCT FROM a."assetId"
      AND origin.status IN ('picked_up','returned')
    LEFT JOIN rental_inspection_records inspection ON inspection.id=a.metadata#>>'{pickupReceipt,batchId}'
      AND inspection."tenantId"=${tenantId} AND inspection."workspaceId"=${workspaceId} AND inspection."orderId"=a."orderId" AND inspection.stage='pickup'
    LEFT JOIN rental_order_changes incoming ON incoming.id=a.metadata#>>'{pickupReceipt,batchId}'
      AND incoming."tenantId"=${tenantId} AND incoming."workspaceId"=${workspaceId} AND incoming."orderId"=a."orderId"
      AND incoming.type='post_pickup_exchange' AND incoming.status='applied'
    LEFT JOIN rental_stock_dispositions d ON d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."orderId"=a."orderId"
      AND d."itemGroupId"=a."itemGroupId" AND d."assetId" IS NOT DISTINCT FROM a."assetId" AND d.quantity=a.quantity
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)
    LEFT JOIN rental_inspection_records received ON received.id=d."inspectionId" AND received."tenantId"=${tenantId}
      AND received."workspaceId"=${workspaceId} AND received."orderId"=a."orderId" AND received.stage='return'
    ORDER BY a."itemGroupId",location,a.id,r.id,d.id`);
  const carrier = await carrierGapEvidence(tx, scope, rows.filter(row => row.fulfillmentMode === "carrier_shipping").map(row => row.orderId));
  const evidence = new Map<string, { row: DeliveryRow; value: AccountingGapEvidence }>();
  for (const row of rows) {
    const item = deliveryEvidence(row, carrier.get(row.orderId));
    const key = JSON.stringify([row.id, row.location]), previous = evidence.get(key);
    if (previous) {
      item.from = null; item.until = null; item.recordedAt = null;
      item.revision = requestFingerprint([previous.value.revision, item.revision]);
    }
    evidence.set(key, { row, value: item });
  }
  return evidence.values();
}

/** 已核单件原订单的缺口沿同一交接时段。缺失的旧分配由消费者保留无据待核。 */
export async function orderDeliveryGapEvidence(tx: RentalCoreFactTransaction, scope: Scope, value: readonly string[]) {
  const ids = [...new Set(value)], result = new Map(ids.map(id => [id, new Map<string, AccountingGapEvidence[]>()]));
  if (!ids.length) return result;
  for (const { row, value } of await deliveryRows(tx, scope, { ids })) {
    const orders = row.assetId && result.get(row.assetId);
    if (!orders) throw new ServiceUnavailableException("交付缺口超出原单件范围");
    const evidence = orders.get(row.orderId) ?? [];
    evidence.push(value);
    orders.set(row.orderId, evidence);
  }
  return result;
}

/** 同池未映射的原件只列缺口。已核实的养护工单只交给对应批次，不能在其他批次继续列为未归属。 */
export async function poolGapSources(tx: RentalCoreFactTransaction, scope: Scope, value: readonly GapPool[],
  workByLot: Map<string, LotWorkOrigin[]> | false, includeDeliveries = true) {
  const pools = [...new Map(value.map(pool => [gapPoolKey(pool), pool])).values()];
  const result = new Map<string, AccountingGapSource[]>();
  if (!pools.length) return result;
  const evidence = new Map(pools.map(pool => [gapPoolKey(pool), { orders: [] as AccountingGapEvidence[], works: [] as AccountingGapEvidence[] }]));
  const deliveries = includeDeliveries ? await deliveryRows(tx, scope, { pools }) : [];
  for (const { row, value } of deliveries) {
    const pool = evidence.get(gapPoolKey(row));
    if (!pool) throw new ServiceUnavailableException("缺口来源超出原数量池范围");
    pool.orders.push(value);
  }
  const works = workByLot ? await readWorks(tx, scope, { pools }) : [];
  const origins = await lotWorkOrigins(tx, scope, works);
  for (const row of works) {
    const origin = origins.get(row.id);
    if (origin) {
      const linked = workByLot && workByLot.get(origin.lotId);
      if (linked) {
        if (linked.length >= 500) throw new ConflictException("工单数量超出本次完整核对上限");
        linked.push(origin);
      }
      continue;
    }
    const pool = evidence.get(gapPoolKey(row));
    if (!pool) throw new ServiceUnavailableException("养护来源超出原数量池范围");
    pool.works.push(workEvidence(row));
  }
  for (const [key, pool] of evidence) result.set(key, [
    ...(includeDeliveries ? [accountingGapSource("lot_order_unlinked", pool.orders, scope.zone)] : []),
    accountingGapSource("lot_work_unlinked", pool.works, scope.zone)
  ]);
  return result;
}
