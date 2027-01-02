/** 仅取原分配、实物交接和换货凭据。分批归还按原领取数量守恒，缺少交接时点不采用计划归还时间。 */
import { assetWindows, markLimitedViews, UtilizationReadLimit, type UtilizationRead } from "./postgres-asset-utilization-batch";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId } from "./asset-operating-profile";
import { assetPossession, type CarrierPossessionEvent } from "./asset-possession";
import { missingReservation, readReservationTimeline, reservationCutoff, type AssetSiteChange, type UtilizationHistory } from "./asset-utilization-history";
import { decodePossessionJson } from "./postgres-asset-possession";
import { carrierParcelEvidence } from "./postgres-dispatch-occupancy";
import { postgresUtc } from "./postgres-utc";
import type { RentalAllocationPickupReceipt, RentalRuleConfig } from "./contracts";
import type { RentalAssetPossession } from "./asset-rental-lineage";
import { requestFingerprint } from "./postgres-idempotency";
import { accountingFactRevision, accountingFactRows, type AccountingFactObserver } from "./asset-accounting-fact-version";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import type { LotPossessionMapping, LotPortion } from "./postgres-asset-utilization-lot";

export interface UtilizationPool { itemGroupId: string; locationId: string }
export interface StockRead extends UtilizationRead { pool: UtilizationPool }
export const poolKey = ({ itemGroupId, locationId }: UtilizationPool) => JSON.stringify([itemGroupId, locationId]);

/** 按精确的型号、地点对传入本批范围，不把两个独立 IN 列表拼成未请求的库存池。 */
export function stockWindows(items: StockRead[], openings?: Map<string, number>) {
  const rows = items.map(({ pool, history }) => sql`(${pool.itemGroupId}::text,${pool.locationId}::text,
    ${postgresUtc(new Date(openings?.get(poolKey(pool)) ?? history.start))},${postgresUtc(new Date(history.end))})`);
  return sql`(VALUES ${join(rows)}) AS requested("itemGroupId","locationId",lo,hi)`;
}
export interface UtilizationSourceScope {
  tenantId: string; workspaceId: string;
  orders: Prisma.RentalOrderWhereInput;
  locations?: readonly string[];
  assertExit: (row: UtilizationExitAccess) => void;
}
const sourceLimit = 10000;
const assignment = z.object({
  reservationId: assetProfileId.optional(), locationId: assetProfileId.optional(),
  assignedAt: z.string().datetime({ offset: true }).optional(), exchangeId: assetProfileId.optional()
});
const proof = assignment.extend({
  pickupReceipt: allocationPickupReceiptSchema,
  returnReceipt: z.object({ batchId: z.string().min(1).max(191), returnedAt: z.string().datetime({ offset: true }),
    quantity: z.number().int().positive(), sourceAllocationId: assetProfileId, orderLineId: assetProfileId }).optional()
});
const legacyReturn = proof.omit({ pickupReceipt: true });
interface AllocationRow {
  id: string; orderId: string; orderLineId: string; assetId: string | null; quantity: number; status: string; metadata: unknown;
  linkedLine: boolean; itemGroupId: string | null; fulfillmentMode: string; actualRentalStartAt: Date | null; startAt: Date; endAt: Date;
  locationId: string; reservationId: string | null; receivedAt: Date | null; arrival: string | null; orderedAt: Date;
  reservationQuantity: number | null; fullyReleased: boolean;
  dispositionId: string | null; bufferUntil: Date | null; returnBatchKey: string | null;
  inspectedPickupAt: Date | null; returnInspected: boolean; returnWithoutPickup: boolean;
  reservedAt: Date | null; rule: RentalRuleConfig; exchangedInAt: Date | null; exchangedOutAt: Date | null;
  cancelledAt: Date | null; expiresAt: Date | null; reservationState: string | null;
  orderUpdatedAt?: Date; allocationCreatedAt?: Date; allocationUpdatedAt?: Date; receiptRecordedAt?: Date | null; basisVersion?: string;
}

/** 仅按需交给服务端经营联查。原领取与拆分份额分别列出，不携带客户、经办人或凭证附件。 */
export interface RentalPossessionHandover {
  orderId: string; orderLineId: string; allocationId: string; itemGroupId: string | null;
  locationId: string; returnLocationId: string | null;
  /** 本经营目标获证的份额；数量批次可以只占原拆行的一部分。 */
  quantity: number;
  /** 当前原分配或分次归还拆行的总量。 */
  allocationQuantity: number;
  /** 同源各拆行共用最初的 sourceAllocationId、quantity 和领取批号。 */
  pickup: RentalAllocationPickupReceipt;
  /** 客户占有终点；承运交寄与仓库实收分别列出。 */
  returned: { kind: "return_receipt" | "carrier_handoff" | "return_disposition"; id: string; occurredAt: string; recordedAt: string | null } | null;
  /** 原仓库处置的实际实收及登记时间。 */
  received: { id: string; occurredAt: string; recordedAt: string | null } | null;
  exchangeIn: { id: string; occurredAt: string; recordedAt: string } | null;
  exchangeOut: { id: string; occurredAt: string; recordedAt: string } | null;
  orderUpdatedAt: string | null; allocationCreatedAt: string | null; allocationUpdatedAt: string | null;
  sourceCreatedAt: string | null; sourceUpdatedAt: string | null; version: string;
}
export type RentalPossessionObserver = (targetId: string, row: RentalPossessionHandover) => void;

export interface Shipment {
  basisVersion?: string;
  events: CarrierPossessionEvent[];
  dispatched?: { id: string; at: number };
  received?: number;
  receiptConflict?: boolean;
  conflict?: boolean;
  registrations?: Map<string, string>;
}

function bounded<T>(rows: T[]) {
  if (rows.length > sourceLimit) throw new UtilizationReadLimit("履约来源");
  return rows;
}

/** 换配、主动释放和部分取消均保留原分配的前后像。整单取消另有原事务的取消时点。 */
async function releasedAssignments(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, rows: AllocationRow[]) {
  const ids = rows.filter(row => row.assetId && row.status === "released").map(row => row.id);
  const releases = new Map<string, number>();
  if (!ids.length) return releases;
  const transitions = await tx.$queryRaw<Array<{ id: string; at: string | null }>>(sql`
    SELECT a.id,step->>'at' AS at FROM rental_allocations a
    JOIN rental_orders o ON o.id=a."orderId" AND o."tenantId"=${scope.tenantId} AND o."workspaceId"=${scope.workspaceId}
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.assignment->'history')='array'
      THEN o.assignment->'history' END) AS events(step)
    WHERE a.id IN (${join(ids)}) AND a.status='released'
      AND step->'after' @> jsonb_build_array(jsonb_build_object('id',a.id,'assetId',a."assetId",'status','released'))
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(step->'before')='array'
        THEN step->'before' END) AS items(item) WHERE item->>'id'=a.id AND item->>'assetId'=a."assetId"
        AND item->>'orderLineId'=a."orderLineId" AND item->>'status' IN ('pre_assigned','locked','allocated'))
    LIMIT ${sourceLimit + 1}`);
  const instant = z.string().datetime({ offset: true });
  for (const row of bounded(transitions)) {
    const time = instant.safeParse(row.at);
    releases.set(row.id, !releases.has(row.id) && time.success ? Date.parse(time.data) : NaN);
  }
  return releases;
}

/** 仅传入本次已获权的原单。同单分配共用原承运里程碑，跟踪号、地址和文件内容不进入经营结果。 */
export async function carrierEvidence<Scope extends Pick<UtilizationSourceScope, "tenantId" | "workspaceId">>(
  tx: Pick<RentalCoreFactTransaction, "$queryRaw">, scope: Scope, orderIds: string[], asOf: number, detailed = false) {
  const ids = [...new Set(orderIds)];
  const byOrder = new Map<string, Shipment>();
  if (!ids.length) return byOrder;
  type Event = CarrierPossessionEvent["type"] | "outbound_dispatched" | "warehouse_received";
  type Original = { id: string; orderId: string; type: Event; at: Date; proof?: unknown; createdAt?: Date; basisVersion?: string };
  const events = await tx.$queryRaw<Array<Original & { verified: boolean }>>(sql`
    SELECT id,"orderId",type,"occurredAt" AS at,${carrierParcelEvidence} AS verified
      ${detailed ? sql`,CASE WHEN octet_length("evidenceFileAssetIds"::text) <= 16384 THEN "evidenceFileAssetIds" END AS proof,
        "createdAt",encode(sha256(convert_to(to_jsonb(e)::text,'UTF8')),'hex') AS "basisVersion"` : sql``}
    FROM rental_carrier_shipment_events e WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId}
      AND "orderId" IN (${join(ids)}) AND type IN ('outbound_dispatched','customer_signed','customer_handoff','warehouse_received')
      AND "createdAt"<=${postgresUtc(new Date(asOf))} AND "occurredAt"<=${postgresUtc(new Date(asOf))}
    ORDER BY "occurredAt", id LIMIT ${sourceLimit + 1}`);
  // 同向核验是本次判定，历史原件摘要只包含原行已有字段。
  const originals = new Map<string, Original[]>();
  for (const { verified, ...event } of bounded(events)) {
    if (detailed) {
      const records = originals.get(event.orderId) ?? [];
      records.push(event);
      originals.set(event.orderId, records);
    }
    const shipment: Shipment = byOrder.get(event.orderId) ?? { events: [] };
    if (event.createdAt) {
      shipment.registrations ??= new Map();
      shipment.registrations.set(event.id, event.createdAt.toISOString());
    }
    if (event.type === "outbound_dispatched") {
      if (shipment.dispatched || !verified) shipment.conflict = true;
      shipment.dispatched = { id: event.id, at: event.at.getTime() };
    } else if (event.type === "warehouse_received") {
      // 退件验收与原交寄冲突时，已证的客户占有终点仍成立，仓收时点和跨店入库待核。
      if (shipment.received !== undefined || !verified) shipment.receiptConflict = true;
      shipment.received = event.at.getTime();
    } else shipment.events.push({ id: event.id, type: event.type, at: event.at.toISOString(), verified });
    byOrder.set(event.orderId, shipment);
  }
  for (const [id, shipment] of byOrder) {
    // 发运和签收可在同一毫秒，读完本单再把发运缺证传给只消费交接事件的履历。
    // 仓收冲突只影响实收，客户交寄仍按自己的原件核对。
    if (!shipment.dispatched || shipment.conflict) {
      for (const event of shipment.events) if (event.type === "customer_signed") event.verified = false;
    }
    if (detailed) shipment.basisVersion = accountingFactRevision(accountingFactRows(originals.get(id) ?? [], row => row.id));
  }
  return byOrder;
}

/** 交寄结束客户占有。异店实收必须有同单发运、签收、交寄与仓库验收，归还处置的登记可以更晚。 */
export function warehouseReceipt(shipment: Shipment | undefined, actualStart: Date | null, receivedAt: Date | null) {
  if (!shipment?.dispatched || shipment.conflict || shipment.receiptConflict || shipment.received === undefined || !actualStart || !receivedAt
    || shipment.events.length !== 2 || shipment.events.some(event => !event.verified)) return;
  const [signed, handoff] = shipment.events;
  if (signed.type !== "customer_signed" || handoff.type !== "customer_handoff") return;
  const start = Date.parse(signed.at), end = Date.parse(handoff.at);
  if (shipment.dispatched.at <= start && start === actualStart.getTime() && start < end
    && end <= shipment.received && shipment.received <= receivedAt.getTime()) return shipment.received;
}

/** 已发出未签收是原库在途。换入物按自己的实物交接起算，不能继承旧物的出库在途。 */
function outbound(history: UtilizationHistory, row: AllocationRow, shipment: Shipment | undefined, sites: AssetSiteChange[]) {
  const sent = shipment?.dispatched;
  if (!sent) return;
  const signed = row.actualRentalStartAt?.getTime();
  if (signed !== undefined && signed < sent.at) {
    history.gap("source_conflict", signed, history.end, row.id);
    return;
  }
  if (sent.at >= history.end) return;
  history.add("transit", sent.id, row.locationId, sent.at, signed ?? history.end, row.quantity);
  if (row.assetId) sites.push({ at: sent.at, locationId: row.locationId, sourceId: sent.id });
}

type MappedLine = UtilizationPool & { orderId: string; orderLineId: string; until: number };
const mappedLineKey = (row: Pick<MappedLine, "orderId" | "orderLineId" | "locationId"> & { itemGroupId: string | null }) =>
  JSON.stringify([row.orderId, row.orderLineId, row.itemGroupId, row.locationId]);
type AssetSubject = { assetId: string; history: UtilizationHistory };
type ReadSubject = { assets: (AssetSubject | (AssetSubject & UtilizationRead))[] } | { stocks: StockRead[] }
  | { mappedLines: MappedLine[] };

function requestedLines(rows: MappedLine[]) {
  const lines = rows.map(row => sql`(${row.orderId}::text,${row.orderLineId}::text,${row.itemGroupId}::text,
    ${row.locationId}::text,${postgresUtc(new Date(row.until))})`);
  return sql`JOIN (VALUES ${join(lines)}) AS requested("orderId","orderLineId","itemGroupId","locationId",hi)
    ON requested."orderId"=a."orderId" AND requested."orderLineId"=a."orderLineId"
      AND requested."itemGroupId"=a."itemGroupId" AND requested."locationId"=coalesce(r."locationId",o."fulfillmentLocationId")`;
}

/** 一批成员共用订单可见性、交接和承运原件。批次按订单行取全所有拆分，单件按稳定实物编号分发。 */
async function readEvidence(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, subject: ReadSubject, asOf: number, detailed = false) {
  const { tenantId, workspaceId } = scope;
  const serialized = "assets" in subject;
  const stocks = "stocks" in subject;
  const until = serialized ? sql`opening.hi` : sql`requested.hi`;
  // 旧单件分配可以缺型号。只沿分配明确指向的同单同行预占取回，不能借套装父行或今天的资产型号。
  const group = serialized ? sql`coalesce(a."itemGroupId",r."itemGroupId")` : sql`a."itemGroupId"`;
  const links = sql`LEFT JOIN rental_reservations r ON r."orderId"=o.id AND r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderLineId"=a."orderLineId" AND (r."itemGroupId"=a."itemGroupId" OR r.id=a.metadata->>'reservationId'
        AND (a.status='released' OR a."assetId" IS NOT NULL AND a."itemGroupId" IS NULL AND jsonb_typeof(a.metadata->'reservationId')='string'))
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    LEFT JOIN rental_stock_dispositions d ON d."orderId"=o.id AND d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId"
      AND d."itemGroupId"=${group} AND d."assetId" IS NOT DISTINCT FROM a."assetId" AND d.quantity=a.quantity
      AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',a.id)`;
  const poolJoin = stocks ? sql`JOIN ${stockWindows(subject.stocks)} ON requested."itemGroupId"=a."itemGroupId"
    AND requested."locationId"=coalesce(r."locationId",o."fulfillmentLocationId")`
    : serialized ? sql`` : requestedLines(subject.mappedLines);
  // 按本批单件各取一次期初实收时点，保留同一毫秒的所有交接，不在每条旧分配上重扫处置表。
  const opening = serialized ? sql`JOIN (
    SELECT requested."assetId",requested.lo,requested.hi,max(d."receivedAt") AS at
    FROM ${assetWindows(subject.assets)} LEFT JOIN rental_stock_dispositions d ON d."assetId"=requested."assetId"
      AND d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."receivedAt"<=requested.lo
    GROUP BY requested."assetId",requested.lo,requested.hi
  ) opening ON opening."assetId"=a."assetId"` : sql``;
  // 同一份领取跨窗分批归还，仍须读齐拆分行对账。合读和受限窗口使用相同的期初裁定。
  function relevant(from: ReturnType<typeof sql>, lastReceipt: ReturnType<typeof sql>) {
    const closed = sql`a.status='returned' AND r.status='released' AND r."releasedQuantity"=r.quantity
      AND r."endAt"<=${from} AND r."updatedAt"<${from} AND d."receivedAt"<=${from}`;
    return serialized ? sql`(${closed} AND d."bufferUntil"<=${from} AND d."receivedAt"<${lastReceipt}) IS NOT TRUE
      AND (a.status='released' AND r.status='cancelled' AND o."cancelledAt"<=${from} AND d.id IS NULL
        AND a.metadata->'pickupReceipt' IS NULL AND a.metadata->'returnReceipt' IS NULL) IS NOT TRUE`
      : stocks ? sql`a."assetId" IS NULL AND (${closed}) IS NOT TRUE` : sql`a."assetId" IS NULL`;
  }
  const resource = relevant(serialized ? sql`opening.lo` : sql`requested.lo`, sql`opening.at`);
  // 签收会把预占平移到实际租期，换出也可能将预占起点改成创建时间。首次交接前仍按原约定起点还原准备期。
  // 换出前像只冻结一条 allocation，后像包含整行 allocations。换入后分批归还仍沿原领取键和原件数核对。
  const all = await tx.$queryRaw<AllocationRow[]>(sql`
    SELECT a.id,a."orderId",a."orderLineId",a."assetId",a.quantity,a.status,${group} AS "itemGroupId",l.id IS NOT NULL AS "linkedLine",
      CASE WHEN octet_length(a.metadata::text)<=16384 THEN a.metadata END AS metadata,
      o."fulfillmentMode",o."actualRentalStartAt",o."createdAt" AS "orderedAt",
      CASE WHEN incoming.id IS NULL AND (outgoing.id IS NOT NULL OR o."fulfillmentMode"='carrier_shipping') THEN o."startAt"
        ELSE coalesce(r."startAt",o."startAt") END AS "startAt",
      coalesce(r."endAt",o."effectiveEndAt",o."endAt") AS "endAt",r."createdAt" AS "reservedAt",r."expiresAt",o."cancelledAt",
      upper(r.status::text) AS "reservationState",
      jsonb_build_object('fulfillment',jsonb_build_object(
        'pickupBufferMinutes',o."ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}',
        'returnBufferMinutes',o."ruleSnapshot"#>'{fulfillment,returnBufferMinutes}')) AS rule,
      incoming."appliedAt" AS "exchangedInAt",outgoing."appliedAt" AS "exchangedOutAt",
      pickup."createdAt" AS "inspectedPickupAt",
      (a."assetId" IS NOT NULL AND a.status='returned' AND a.metadata->'pickupReceipt' IS NULL
        AND a.metadata->'exchangeId' IS NULL AND (a.metadata IS NULL OR jsonb_typeof(a.metadata)='object' AND octet_length(a.metadata::text)<=16384)
        AND r."releasedQuantity" BETWEEN 1 AND r.quantity
        AND (r.status='released' AND r."releasedQuantity"=r.quantity OR r.status='fulfilled' AND r."releasedQuantity"<r.quantity)
        AND d.id IS NOT NULL AND d."returnBatchKey" NOT LIKE 'exchange:%'
        AND d."receivedAt" BETWEEN r."createdAt" AND d."createdAt" AND d."createdAt"<=${postgresUtc(new Date(asOf))}) AS "returnWithoutPickup",
      (d.id IS NULL OR d."bufferUntil">=d."receivedAt" AND d."locationId"=CASE WHEN outgoing.id IS NOT NULL
        THEN coalesce(outgoing.request->>'exchangeLocationId',o."fulfillmentLocationId")
        ELSE coalesce(o."returnLocationId",o."fulfillmentLocationId") END
        AND (d."inspectionId" IS NULL OR (received.id IS NOT NULL AND received."createdAt"<=d."receivedAt"
        AND (received.results #> '{__r1InspectionMeta,returnedItems}' IS NULL
          OR received.results #> '{__r1InspectionMeta,returnedItems}'='[]'::jsonb
          OR received.results #> '{__r1InspectionMeta,returnedItems}' @> jsonb_build_array(
            jsonb_build_object('allocationId',a.id,'quantity',a.quantity)))))) AS "returnInspected",
      coalesce(r."locationId",o."fulfillmentLocationId") AS "locationId",r.id AS "reservationId",
      r.quantity AS "reservationQuantity",(r.status='released' AND r."releasedQuantity"=r.quantity
        AND (l."inventoryMode"='quantity' AND l."itemGroupId"=a."itemGroupId" OR l."inventoryMode"='bundle')
        AND l."cancelledQuantity"=0) AS "fullyReleased",
      d.id AS "dispositionId",d."receivedAt",d."locationId" AS arrival,d."bufferUntil",d."returnBatchKey"
      ${detailed ? sql`,o."updatedAt" AS "orderUpdatedAt",a."createdAt" AS "allocationCreatedAt",
        a."updatedAt" AS "allocationUpdatedAt",d."createdAt" AS "receiptRecordedAt",
        encode(sha256(convert_to(jsonb_build_object('allocation',to_jsonb(a),'reservation',to_jsonb(r),'return',to_jsonb(d),
          'pickup',jsonb_build_object('id',pickup.id,'createdAt',pickup."createdAt"),
          'inspection',jsonb_build_object('id',received.id,'createdAt',received."createdAt"),
          'incoming',incoming.id,'outgoing',outgoing.id)::text,'UTF8')),'hex') AS "basisVersion"` : sql``}
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    ${opening}
    LEFT JOIN rental_order_lines l ON l.id=a."orderLineId" AND l."orderId"=o.id
    ${links}
    ${poolJoin}
    LEFT JOIN rental_inspection_records pickup ON pickup.id=a.metadata #>> '{pickupReceipt,batchId}'
      AND pickup."tenantId"=o."tenantId" AND pickup."workspaceId"=o."workspaceId" AND pickup."orderId"=o.id AND pickup.stage='pickup'
    LEFT JOIN rental_inspection_records received ON received.id=d."inspectionId" AND received.stage='return'
      AND received."tenantId"=o."tenantId" AND received."workspaceId"=o."workspaceId" AND received."orderId"=o.id
    LEFT JOIN rental_order_changes incoming ON incoming.id=a.metadata #>> '{pickupReceipt,batchId}'
      AND incoming."orderId"=o.id AND incoming."tenantId"=o."tenantId" AND incoming."workspaceId"=o."workspaceId"
      AND incoming.type='post_pickup_exchange' AND incoming.status='applied' AND incoming.request->>'orderLineId'=a."orderLineId"
      AND incoming."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object(
        'id',a.metadata #>> '{pickupReceipt,sourceAllocationId}','orderLineId',a."orderLineId",'itemGroupId',${group},
        'status','picked_up','metadata',jsonb_build_object('reservationId',r.id,'pickupReceipt',a.metadata->'pickupReceipt')))
    LEFT JOIN rental_order_changes outgoing ON outgoing.id=a.metadata->>'exchangeId'
      AND outgoing."orderId"=o.id AND outgoing."tenantId"=o."tenantId" AND outgoing."workspaceId"=o."workspaceId"
      AND outgoing.type='post_pickup_exchange' AND outgoing.status='applied' AND outgoing.request->>'orderLineId'=a."orderLineId"
      AND outgoing.request->>'allocationId'=a.id AND outgoing."beforeSnapshot"->'allocation' @> jsonb_build_object(
        'id',a.id,'orderLineId',a."orderLineId",'itemGroupId',${group},'quantity',a.quantity,'status','picked_up')
      AND outgoing."afterSnapshot"->'allocations' @> jsonb_build_array(jsonb_build_object('id',a.id,'status','returned',
        'metadata',jsonb_build_object('returnReceipt',a.metadata->'returnReceipt')))
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND ${resource}
      AND (a.status IN ('returned','picked_up','allocated','pre_assigned','locked')
        OR a.status='released' AND a."assetId" IS NOT NULL OR a.metadata->'pickupReceipt' IS NOT NULL)
      AND o."createdAt" < ${until}
    ORDER BY a.id LIMIT ${sourceLimit + 1}`);
  bounded(all);
  // 全空间的原单已由上面的租户和空间联接核定。地点或本人范围仍交原订单可见性条件逐批裁定。
  let visible: Set<string> | undefined;
  if (all.length && Object.keys(scope.orders).length) {
    const ids = [...new Set(all.map(row => row.orderId))];
    const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids }, AND: [scope.orders] },
      select: { id: true }, take: ids.length });
    visible = new Set(orders.map(row => row.id));
  }
  const locations = scope.locations && new Set(scope.locations);
  const hidden = new Set<string>(), groups = new Map<string, AllocationRow[]>();
  const hiddenIds = new Set<string>();
  const assetRows: AllocationRow[] = [], carriers: string[] = [];
  for (const row of all) {
    const key = serialized ? row.assetId! : stocks
      ? poolKey({ itemGroupId: row.itemGroupId!, locationId: row.locationId }) : mappedLineKey(row);
    if (visible && !visible.has(row.orderId) || locations && (!locations.has(row.locationId) || row.arrival && !locations.has(row.arrival))) {
      hidden.add(key);
      hiddenIds.add(row.id);
      continue;
    }
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
    if (serialized) assetRows.push(row);
    if (row.status !== "released" && row.fulfillmentMode === "carrier_shipping") carriers.push(row.orderId);
  }
  if (hidden.size && !detailed && (serialized || stocks)) {
    // 原经营交接及养护读口没有月份投影，仍沿整窗遮蔽。多月报表只核这批受限分配命中了哪些原请求。
    const views: UtilizationRead[] = [];
    for (const item of serialized ? subject.assets : subject.stocks) {
      const key = "assetId" in item ? item.assetId : poolKey(item.pool);
      if (!("periods" in item) || !hidden.has(key)) continue;
      hidden.delete(key);
      if (item.periods.length === 1) item.limitedViews.set(item.periods[0].index, item.history.window);
      else views.push(item);
    }
    const target = serialized ? sql`a."assetId"=p.id`
      : sql`a."itemGroupId"=p.id AND coalesce(r."locationId",o."fulfillmentLocationId")=p."locationId"`;
    const receipt = sql`(SELECT max(received."receivedAt") FROM rental_stock_dispositions received
      WHERE received."assetId"=p.id AND received."tenantId"=${tenantId} AND received."workspaceId"=${workspaceId}
        AND received."receivedAt"<=p.lo)`;
    await markLimitedViews(tx, views, sql`EXISTS (
      SELECT 1 FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId" ${links}
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o."createdAt"<p.hi AND ${target}
        AND a.id IN (SELECT jsonb_array_elements_text(${JSON.stringify([...hiddenIds])}::jsonb))
        AND ${relevant(sql`p.lo`, receipt)}
    )`);
  }
  const released = await releasedAssignments(tx, scope, assetRows);
  const carrier = await carrierEvidence(tx, scope, carriers, asOf, detailed);
  const bound = new Map<string, Map<string, number>>();
  type Hold = { assetId: string; orderId: string; at: Date | null; id?: string };
  const holdFacts: Hold[] = [];
  if (assetRows.length) {
    // 同一订单可多次改配。只取本次命中的实物与原单配对，先去重，避免一条状态行被分配数放大。
    const pairs = assetRows.map(({ assetId, orderId }) => ({ assetId, orderId }));
    const holds = await tx.$queryRaw<Hold[]>(sql`
      WITH requested AS (
        SELECT DISTINCT * FROM jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) AS pair("assetId" text,"orderId" text)
      )
      SELECT h."assetId",h."sourceId" AS "orderId",${detailed ? sql`h.id,h."createdAt" AS at`
        : sql`CASE WHEN count(*)=1 THEN min(h."createdAt") END AS at`}
      FROM requested r JOIN rental_asset_status_history h ON h."assetId"=r."assetId" AND h."sourceId"=r."orderId"
      WHERE h."tenantId"=${tenantId} AND h."workspaceId"=${workspaceId} AND h.source='order' AND h."toStatus"='reserved'
        AND h."createdAt"<=${postgresUtc(new Date(asOf))}
      ${detailed ? sql`ORDER BY h."assetId",h."sourceId",h.id LIMIT ${sourceLimit + 1}`
        : sql`GROUP BY h."assetId",h."sourceId"`}`);
    if (detailed) holdFacts.push(...bounded(holds));
    for (const hold of holds) {
      const times = bound.get(hold.assetId) ?? new Map<string, number>();
      times.set(hold.orderId, times.has(hold.orderId) ? NaN : hold.at?.getTime() ?? NaN);
      bound.set(hold.assetId, times);
    }
  }
  return { groups, hidden, bound, releases: released, carrier, holdFacts };
}

function possessionSource(evidence: Evidence, key: string, targetId: string, observe: AccountingFactObserver) {
  const rows = evidence.groups.get(key) ?? [];
  const orders = [...new Set(rows.map(row => row.orderId))].sort();
  observe(targetId, "possession:" + key, accountingFactRevision({
    // 原版本已在 basisVersion 绑定分配、预占和处置。区间判定派生值不重复计入经营原件摘要。
    hidden: evidence.hidden.has(key), rows: accountingFactRows(rows.map(({ reservationState, returnWithoutPickup, ...source }) => source), row => row.id),
    holds: accountingFactRows(evidence.holdFacts.filter(row => row.assetId === key), row => row.id ?? row.orderId),
    releases: accountingFactRows(rows.map(row => ({ id: row.id, at: evidence.releases.get(row.id) ?? null })), row => row.id),
    carriers: orders.map(id => ({ id, version: evidence.carrier.get(id)?.basisVersion ?? null }))
  }));
}

type Evidence = Awaited<ReturnType<typeof readEvidence>>;

export async function readStockPossessions(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope, stocks: StockRead[]) {
  const evidence = await readEvidence(tx, scope, { stocks }, stocks[0].history.asOf);
  const pickups = new Map(stocks.map(({ pool, history }) => {
    const key = poolKey(pool);
    if (evidence.hidden.has(key)) history.gap("scope_limited");
    const { byReservation } = applyEvidence(indexAllocations(evidence.groups.get(key) ?? []), evidence, history, []);
    return [key, byReservation];
  }));
  return { pickups, carrier: evidence.carrier };
}

export async function readLotPossessions(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope,
  mappings: Array<LotPossessionMapping & { history: UtilizationHistory; lot: UtilizationPool & { id?: string } }>,
  observe?: RentalPossessionObserver, sources?: AccountingFactObserver) {
  type Mapping = (typeof mappings)[number];
  type Line = MappedLine & { targets: Map<Mapping, Map<string, LotPortion>> };
  const lines = new Map<string, Line>();
  for (const mapping of mappings) for (const [id, part] of mapping.portions) {
    const { itemGroupId, locationId } = mapping.lot;
    const key = mappedLineKey({ ...part, itemGroupId, locationId });
    const line = lines.get(key) ?? { orderId: part.orderId, orderLineId: part.orderLineId,
      itemGroupId, locationId, until: mapping.until, targets: new Map<Mapping, Map<string, LotPortion>>() };
    line.until = Math.max(line.until, mapping.until);
    const portions = line.targets.get(mapping) ?? new Map<string, LotPortion>();
    portions.set(id, part);
    line.targets.set(mapping, portions);
    lines.set(key, line);
  }
  // 同一父行的各必选型号分别核量；同池各批共用完整领取链，不把父套数当作子件数。
  async function consume(mappedLines: Line[]): Promise<void> {
    let evidence: Evidence;
    try { evidence = await readEvidence(tx, scope, { mappedLines }, mappings[0].history.asOf, !!observe || !!sources); }
    catch (error) {
      // 超量时只能沿完整费用行拆批，不能把一次领取的分次归还切断。
      if (!(error instanceof UtilizationReadLimit) || mappedLines.length <= 1) throw error;
      const middle = Math.floor(mappedLines.length / 2);
      await consume(mappedLines.slice(0, middle));
      await consume(mappedLines.slice(middle));
      return;
    }
    for (const line of mappedLines) {
      const id = mappedLineKey(line), { targets } = line;
      if (sources) for (const mapping of targets.keys())
        if (mapping.lot.id) possessionSource(evidence, id, mapping.lot.id, sources);
      if (evidence.hidden.has(id)) {
        for (const [mapping, portions] of targets) for (const part of portions.values())
          mapping.history.gap("scope_limited", Math.max(mapping.from, part.pickup), Math.min(mapping.until, part.returned));
        continue;
      }
      const index = indexAllocations(evidence.groups.get(id) ?? []);
      for (const [mapping, portions] of targets) {
        applyEvidence(index, evidence, mapping.history, [], undefined, { ...mapping, portions },
          observe && mapping.lot.id ? row => observe(mapping.lot.id!, row) : undefined);
      }
    }
  }
  const selected = [...lines.values()];
  for (let i = 0; i < selected.length; i += 512) await consume(selected.slice(i, i + 512));
}

export async function readAssetPossessions(tx: RentalCoreFactTransaction, scope: UtilizationSourceScope,
  items: { assetId: string; history: UtilizationHistory; sites: AssetSiteChange[] }[], observe?: RentalPossessionObserver,
  sources?: AccountingFactObserver) {
  const evidence = await readEvidence(tx, scope, { assets: items }, items[0].history.asOf, !!observe || !!sources);
  return items.map(({ assetId, history, sites }) => {
    if (sources) possessionSource(evidence, assetId, assetId, sources);
    if (evidence.hidden.has(assetId)) history.gap("scope_limited");
    return applyEvidence(indexAllocations(evidence.groups.get(assetId) ?? []), evidence, history, sites, assetId, undefined,
      observe ? row => observe(assetId, row) : undefined);
  });
}

/** 同一行可按实收数量分到多个经营批次。先在完整行上核原领取总量，再分别取用各批实际份额。 */
function indexAllocations(authorized: AllocationRow[]) {
  // 一条分配关联多个处置或预占时不能任选其一。其余原领取链仍可各自核对。
  const byId = new Map<string, AllocationRow>();
  const ambiguous = new Map<string, number>();
  for (const row of authorized) {
    if (byId.has(row.id)) ambiguous.set(row.id, row.orderedAt.getTime());
    else byId.set(row.id, row);
  }
  for (const id of ambiguous.keys()) byId.delete(id);
  const totals = new Map<string, number>();
  const parsed = new Map<string, z.infer<typeof proof> | undefined>();
  let quantity = 0;
  for (const row of byId.values()) {
    const metadata = proof.safeParse(decodePossessionJson(row.metadata)).data;
    parsed.set(row.id, metadata);
    const source = metadata?.pickupReceipt.sourceAllocationId;
    if (source) totals.set(source, (totals.get(source) ?? 0) + row.quantity);
    quantity += row.quantity;
  }
  return { byId, ambiguous, parsed, totals, quantity };
}

function matchesReturn(row: AllocationRow, sourceId: string, receipt: z.infer<typeof proof>["returnReceipt"]) {
  if (!receipt) return true;
  return row.status === "returned" && receipt.sourceAllocationId === sourceId && receipt.quantity === row.quantity
    && receipt.orderLineId === row.orderLineId && (!row.receivedAt || row.returnBatchKey === receipt.batchId
      && Date.parse(receipt.returnedAt) <= row.receivedAt.getTime());
}

function recordArrival(history: UtilizationHistory, sites: AssetSiteChange[], row: AllocationRow, at: number) {
  if (!row.dispositionId || !row.receivedAt || !row.bufferUntil || !row.arrival) return;
  sites.push({ sourceId: row.id, fromLocationId: row.locationId, locationId: row.arrival, at });
  history.add("buffer", row.dispositionId, row.arrival, row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
}

function applyEvidence(index: ReturnType<typeof indexAllocations>, { bound, releases, carrier }: Evidence,
  history: UtilizationHistory, sites: AssetSiteChange[], assetId?: string, mapping?: LotPossessionMapping,
  observe?: (row: RentalPossessionHandover) => void) {
  const serialized = assetId !== undefined;
  const reservedAt = serialized ? bound.get(assetId) : undefined;
  const { byId, ambiguous, parsed, totals } = index;
  const rows: AllocationRow[] = [];
  if (mapping) {
    for (const [id, part] of mapping.portions) {
      const row = byId.get(id);
      const start = Math.max(mapping.from, part.pickup), end = Math.min(mapping.until, part.returned);
      if (ambiguous.size || row && index.quantity !== part.lineQuantity) history.gap("source_conflict", start, end, id);
      else if (!row) history.gap("lot_untraced", start, end);
      else rows.push(row);
    }
  } else {
    for (const [id, orderedAt] of ambiguous) history.gap("source_conflict", orderedAt, history.end, id);
    for (const row of byId.values()) rows.push(row);
  }
  const byReservation = new Map<string, { quantity: number; returned: number; start: number; reservedStart: number; exchange: boolean }>();
  const reservationOrders = new Set<string>();
  const pickupOrders = new Set<string>();
  for (const row of rows) {
    const portion = mapping?.portions.get(row.id);
    const through = portion && mapping ? Math.min(portion.returned, mapping.until) : history.end;
    const meta = parsed.get(row.id), pickup = meta?.pickupReceipt;
    if (portion) {
      // 原批次确认以整次归还为单位。核实所有批次的合计，只把本批份额计入当前窗口。
      if (!pickup || !row.dispositionId || !row.receivedAt) {
        history.gap(pickup ? "return_missing" : "pickup_missing", portion.pickup, through, row.id);
        continue;
      }
      if (row.orderId !== portion.orderId || row.orderLineId !== portion.orderLineId || row.status !== "returned"
        || !row.fullyReleased || !meta?.reservationId || meta.reservationId !== row.reservationId
        || row.reservationQuantity === null || pickup.quantity > row.reservationQuantity || portion.assigned !== row.quantity
        || portion.pickupBatchId !== pickup.batchId || Date.parse(pickup.pickedUpAt) !== portion.pickup
        || Date.parse(pickup.recordedAt) > portion.recorded || row.receivedAt.getTime() > portion.recorded) {
        history.gap("source_conflict", portion.pickup, through, row.id);
        continue;
      }
    }
    const earliest = row.startAt.getTime();
    // 缺预占时，原单创建只能界定最早可能受影响的区间，不能用来补出领取或绑定时刻。
    const uncertainFrom = row.reservedAt?.getTime() ?? row.orderedAt.getTime();
    const orderHold = reservedAt?.get(row.orderId);
    const cutoff = serialized ? reservationCutoff(row.reservationState, row.reservedAt, row.expiresAt, row.cancelledAt, history.end) : undefined;
    if (!row.linkedLine || row.quantity <= 0 || serialized && row.quantity !== 1 || !row.returnInspected) {
      history.gap("source_conflict", portion?.pickup ?? uncertainFrom, through, row.id);
      continue;
    }
    if (row.status === "released") {
      // 后续承运或交接属于新分配，不能续到原资产上。
      const assigned = assignment.safeParse(decodePossessionJson(row.metadata)).data;
      const release = releases.get(row.id) ?? row.cancelledAt?.getTime();
      const from = assigned?.assignedAt ? Date.parse(assigned.assignedAt) : orderHold;
      if (!serialized || pickup || row.dispositionId || assigned?.locationId && assigned.locationId !== row.locationId) {
        history.gap("source_conflict", uncertainFrom, history.end, row.id);
      } else if (cutoff === undefined || typeof from !== "number" || !row.reservationId || !row.reservedAt || release === undefined
        || !Number.isFinite(release) || release < from || release > history.asOf || row.cancelledAt && release > row.cancelledAt.getTime()) {
        missingReservation(history, row.id, earliest, row.endAt.getTime(), uncertainFrom, cutoff ?? history.end, row.rule);
      } else {
        reservationOrders.add(row.orderId);
        readReservationTimeline(history, row.id, row.locationId, row.quantity, earliest, row.endAt.getTime(),
          Math.max(from, row.reservedAt.getTime()), Math.min(release, cutoff), row.rule);
      }
      continue;
    }
    const shipment = carrier.get(row.orderId);
    const awaitingPickup = ["pre_assigned", "locked", "allocated"].includes(row.status);
    if (shipment?.conflict || shipment?.received !== undefined && !shipment.events.some(event => event.type === "customer_handoff")
      || shipment?.dispatched && shipment.dispatched.at > (row.actualRentalStartAt?.getTime() ?? history.asOf)) {
      history.gap("source_conflict", portion?.pickup ?? uncertainFrom, through, row.id);
      continue;
    }
    if (awaitingPickup) {
      const assigned = assignment.safeParse(decodePossessionJson(row.metadata)).data;
      if (pickup || row.dispositionId || shipment?.events.length || !row.reservationId || !row.reservedAt
        || assigned?.locationId && assigned.locationId !== row.locationId) {
        history.gap("source_conflict", uncertainFrom, history.end, row.id);
        continue;
      }
      const from = assigned?.assignedAt ? Date.parse(assigned.assignedAt) : orderHold;
      // 数量池另按整份预占核实际领取和撤行，避免将关联分配再计一次。
      const fulfilled = row.reservationState === "FULFILLED" || row.reservationState === "RELEASED";
      if (fulfilled && !serialized) continue;
      // 旧换入件可保留 locked。已履约的实物缺领取原件，不能按待领取预占在计划期末恢复闲置。
      if (fulfilled || row.status === "locked" && assigned?.exchangeId) {
        const bound = from !== undefined && Number.isFinite(from) && from <= history.asOf
          ? Math.max(from, row.reservedAt.getTime()) : row.reservedAt.getTime();
        history.gap("pickup_missing", bound, history.end, row.id);
        continue;
      }
      outbound(history, row, shipment, sites);
      if (serialized && cutoff !== undefined && from !== undefined && Number.isFinite(from)) {
        reservationOrders.add(row.orderId);
        readReservationTimeline(history, row.reservationId, row.locationId, row.quantity, earliest, row.endAt.getTime(),
          Math.max(from, row.reservedAt.getTime()), cutoff, row.rule);
      } else if (serialized) {
        missingReservation(history, row.id, earliest, row.endAt.getTime(), row.reservedAt.getTime(), cutoff ?? history.end, row.rule);
      }
      continue;
    }
    if (!pickup || !meta) {
      // 旧单无领取收据时，独立核实的实收仍能证明收货门店及周转，不能据此补出租起点。
      let until = row.receivedAt?.getTime();
      if (serialized) {
        const original = row.returnWithoutPickup && legacyReturn.safeParse(decodePossessionJson(row.metadata) ?? {}).data;
        if (!original || original.locationId && original.locationId !== row.locationId
          || !matchesReturn(row, row.id, original.returnReceipt)
          || original.returnReceipt && Date.parse(original.returnReceipt.returnedAt) < uncertainFrom) until = undefined;
        else if (row.fulfillmentMode === "carrier_shipping") until = warehouseReceipt(shipment, row.actualRentalStartAt, row.receivedAt);
        if (until !== undefined) recordArrival(history, sites, row, until);
      }
      history.gap("pickup_missing", uncertainFrom, until ?? history.end, row.id);
      continue;
    }
    const start = Date.parse(pickup.pickedUpAt), source = byId.get(pickup.sourceAllocationId);
    const origin = source && parsed.get(source.id)?.pickupReceipt;
    const receipt = meta.returnReceipt;
    const exchangeReturn = meta.exchangeId && receipt?.batchId === "exchange:" + meta.exchangeId;
    if (!origin || !source || origin.sourceAllocationId !== source.id || !row.reservationId
      || source.orderId !== row.orderId || source.orderLineId !== row.orderLineId
      || source.itemGroupId !== row.itemGroupId || source.reservationId !== row.reservationId
      || origin.orderLineId !== pickup.orderLineId || origin.quantity !== pickup.quantity || origin.batchId !== pickup.batchId || origin.basis !== pickup.basis
      || origin.pickedUpAt !== pickup.pickedUpAt || origin.recordedAt !== pickup.recordedAt
      || pickup.orderLineId !== row.orderLineId || totals.get(source.id) !== pickup.quantity
      || (pickup.basis === "inspection" || pickup.basis === "carrier_signature")
        && row.inspectedPickupAt?.getTime() !== Date.parse(pickup.recordedAt)
      || pickup.basis === "exchange" && row.exchangedInAt?.getTime() !== start
      || exchangeReturn && row.exchangedOutAt?.getTime() !== Date.parse(receipt.returnedAt)
      || row.returnBatchKey?.startsWith("exchange:") && !exchangeReturn
      || row.dispositionId && row.status !== "returned"
      || serialized && source.id !== row.id
      || meta.locationId && meta.locationId !== row.locationId || source.id !== row.id && !receipt
      || !matchesReturn(row, source.id, receipt)) {
      history.gap("source_conflict", start, through, row.id);
      continue;
    }
    if (Date.parse(pickup.recordedAt) > history.asOf || row.receivedAt && row.receivedAt.getTime() > history.asOf
      || receipt && Date.parse(receipt.returnedAt) > history.asOf) {
      history.gap("history_missing", start, through, row.id);
      continue;
    }
    const previous = byReservation.get(row.reservationId);
    if (previous && (previous.start !== start || previous.reservedStart !== earliest || previous.exchange !== (pickup.basis === "exchange"))) {
      history.gap("source_conflict", Math.min(start, previous.start), through, row.id);
      continue;
    }
    byReservation.set(row.reservationId, { quantity: (previous?.quantity ?? 0) + row.quantity,
      returned: (previous?.returned ?? 0) + (row.status === "returned" ? row.quantity : 0),
      start, reservedStart: earliest, exchange: pickup.basis === "exchange" });
    pickupOrders.add(row.orderId);
    if (!mapping && pickup.basis === "carrier_signature") {
      if (!shipment?.dispatched) history.gap("history_missing", uncertainFrom, start, row.id);
      else outbound(history, row, shipment, sites);
    }
    if (serialized && row.reservedAt) {
      const assigned = !meta.assignedAt || meta.assignedAt === pickup.recordedAt && orderHold !== undefined
        ? orderHold : Date.parse(meta.assignedAt);
      const handedOver = row.reservationState === "FULFILLED" || row.reservationState === "RELEASED" && row.status === "returned";
      if (!handedOver || cutoff === undefined || assigned === undefined || !Number.isFinite(assigned))
        missingReservation(history, row.id, earliest, row.endAt.getTime(), row.reservedAt.getTime(), start, row.rule);
      else {
        reservationOrders.add(row.orderId);
        readReservationTimeline(history, row.reservationId, row.locationId, 1, earliest, row.endAt.getTime(),
          Math.max(row.reservedAt.getTime(), assigned), start, row.rule);
      }
    }
    // 在观察时已知的后续领取可证明本窗中的预占，但不能把领取前的时间计为实际出租。
    if (start >= history.end) continue;
    // 原分配拆成数份归还，先核守恒，再沿同一次实际领取判断每份的终点。整单归还须精确绑定处置键。
    const returned = receipt ?? (row.dispositionId && row.receivedAt && row.status === "returned"
      ? { sourceAllocationId: source.id, returnedAt: row.receivedAt.toISOString(), batchId: row.dispositionId } : null);
    const carrierOrder = row.fulfillmentMode === "carrier_shipping";
    const possession = assetPossession({ id: source.id, status: row.status, current: true,
      exchangeId: meta.exchangeId ?? null, pickupReceipt: pickup, returnReceipt: returned }, carrierOrder ? {
      orderStartAt: row.actualRentalStartAt?.toISOString() ?? null, events: shipment?.events ?? []
    } : undefined);
    if (possession.status !== "closed" && possession.status !== "open") {
      history.gap(possession.status === "missing" ? "return_missing" : "source_conflict", start, through, row.id);
      continue;
    }
    const until = possession.endAt ? Date.parse(possession.endAt) : history.end;
    const carrierReturn = possession.status === "closed" && possession.endSource.kind === "carrier_handoff";
    const arrivalAt = carrierReturn ? warehouseReceipt(shipment, row.actualRentalStartAt, row.receivedAt) : row.receivedAt?.getTime();
    if (mapping && portion) {
      // 批次必须有已释放的整次交接。交寄结束计租，不能拿交寄时间冒充仓库实收。
      if (!row.receivedAt || carrierOrder && (!carrierReturn || arrivalAt === undefined)) {
        history.gap("history_missing", start, through, row.id);
        continue;
      }
      const returnKind = !receipt && !carrierOrder ? "return_disposition" : possession.endSource?.kind;
      if (possession.status !== "closed" || portion.returnKind !== returnKind || portion.returnId !== possession.endSource.id
        || portion.returned !== until || start < mapping.from || until > portion.recorded) {
        history.gap("source_conflict", portion.pickup, through, row.id);
        continue;
      }
      // 计租区间可能晚于领取、早于归还。拆并后只保留本批次的原有效段，不把剩余时间转给后继。
      if (observe && until > history.start) observe(handoverEvidence(row, source, meta, possession, shipment, portion.quantity));
      history.add("rented", row.id, row.locationId, start, Math.min(until, mapping.until), portion.quantity);
      continue;
    }
    if (until > history.start) history.rentalBasis.set(row.id, { itemGroupId: row.itemGroupId,
      at: row.exchangedInAt?.getTime() ?? row.orderedAt.getTime() });
    if (observe && until > history.start) observe(handoverEvidence(row, source, meta, possession, shipment, row.quantity));
    history.add("rented", row.id, row.locationId, start, until, row.quantity);
    // 客户交回的收据能结束出租，但缺少对应的实收处置，后续地点和周转状态仍然待核。
    if (row.status === "returned" && !row.dispositionId) history.gap("return_missing", until, history.end, row.id);
    if (carrierReturn && until < history.end) {
      if (arrivalAt !== undefined || !row.receivedAt && shipment?.received === undefined) {
        history.add("transit", possession.endSource.id, row.locationId, until, arrivalAt ?? history.end, row.quantity);
      } else if (!row.receivedAt) history.gap("return_missing", until, history.end, row.id);
      else history.gap(shipment?.received === undefined ? "history_missing" : "source_conflict", until, history.end, row.id);
    }
    if (serialized) {
      sites.push({ sourceId: row.id, locationId: row.locationId, at: start });
      if (arrivalAt !== undefined) recordArrival(history, sites, row, arrivalAt);
    }
  }
  return { byReservation, reservationOrders, pickupOrders };
}

function handoverEvidence(row: AllocationRow, source: AllocationRow, meta: z.infer<typeof proof>,
  possession: RentalAssetPossession, shipment: Shipment | undefined, quantity: number): RentalPossessionHandover {
  const at = (value: Date | null | undefined) => value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
  const pickup = { ...meta.pickupReceipt };
  const exchangeIn = pickup.basis === "exchange" && row.exchangedInAt
    ? { id: pickup.batchId, occurredAt: row.exchangedInAt.toISOString(), recordedAt: pickup.recordedAt } : null;
  const exchangeOut = meta.exchangeId && meta.returnReceipt?.batchId === "exchange:" + meta.exchangeId && row.exchangedOutAt
    ? { id: meta.exchangeId, occurredAt: row.exchangedOutAt.toISOString(), recordedAt: row.exchangedOutAt.toISOString() } : null;
  let returned: RentalPossessionHandover["returned"] = null;
  if (possession.status === "closed") {
    const kind = !meta.returnReceipt && row.fulfillmentMode !== "carrier_shipping" ? "return_disposition" : possession.endSource.kind;
    const recordedAt = kind === "carrier_handoff" ? shipment?.registrations?.get(possession.endSource.id) ?? null
      : exchangeOut?.occurredAt ?? at(row.receiptRecordedAt);
    returned = { kind, id: possession.endSource.id, occurredAt: possession.endAt, recordedAt };
  }
  const evidence = { orderId: row.orderId, orderLineId: row.orderLineId, allocationId: row.id, itemGroupId: row.itemGroupId,
    locationId: row.locationId, returnLocationId: row.arrival, quantity, allocationQuantity: row.quantity, pickup, returned,
    received: row.dispositionId && row.receivedAt ? { id: row.dispositionId, occurredAt: row.receivedAt.toISOString(), recordedAt: at(row.receiptRecordedAt) } : null,
    exchangeIn, exchangeOut, orderUpdatedAt: at(row.orderUpdatedAt), allocationCreatedAt: at(row.allocationCreatedAt),
    allocationUpdatedAt: at(row.allocationUpdatedAt), sourceCreatedAt: at(source.allocationCreatedAt), sourceUpdatedAt: at(source.allocationUpdatedAt) };
  return { ...evidence, version: requestFingerprint(evidence) };
}
