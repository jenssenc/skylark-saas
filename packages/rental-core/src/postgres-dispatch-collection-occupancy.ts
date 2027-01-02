/** 自营回收沿原分配追到预占。库存和路线共用归还检查，只有本批实际接收的拆行才结束在途占用。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { assetProfileId } from "./asset-operating-profile";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { DispatchLoading } from "./occupancy";
import { requireDispatchGoods } from "./transport-dispatch-load";
import type { DispatchManifestItem } from "./transport-dispatch";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
type Intake = { inspectionId: string | null; quantity: number; receivedAt: Date; createdAt: Date };
type Inspection = { orderId: string; createdAt: Date; quantities: Map<string, number> };
type IntakeOrder = { id: string; createdAt: Date; permitsDirectReturn: boolean };
type ReceivedBatch = IntakeOrder & { returnBatchKey: string; partial: boolean; stockDispositions: (Intake & { allocationId: string })[] };
type CollectionRecord = {
  allocationId: string; reservationId: string; remaining: number; releasedQuantity: number; pickup: unknown; active: boolean;
} & ({ receivedId: null } | Intake & {
  receivedId: string; orderCreatedAt: Date; permitsDirectReturn: boolean; returnBatchKey: string; partial: boolean;
});
type CollectionItem = DispatchManifestItem & { orderId: string; locationId: string; collectedAt: string; intakeFrom: string };
export type CollectionHold = { quantity: number; remaining: number; assetIds: Set<string>; loading: DispatchLoading };
const pending = () => new ServiceUnavailableException("回收交接、原分配与实收份额无法对平，请核对原单");
const quantity = z.number().int().min(1).max(2147483647);
const item = z.object({ allocationId: assetProfileId, quantity });
const inspectedGoods = z.array(z.object({ allocationId: assetProfileId, quantity: z.number().int().positive().safe() }));
const instant = z.string().datetime({ offset: true });
const station = z.object({ orderId: assetProfileId, locationId: assetProfileId, verified: z.literal(true),
  collectedAt: instant, intakeFrom: instant, goods: z.array(item).min(1).max(1000),
  items: z.array(item.extend({ orderLineId: assetProfileId, itemGroupId: assetProfileId,
    assetId: assetProfileId.nullable(), sourceQuantity: quantity })).min(1).max(1000) });

/** 每张检查只查一次实收拆行和数量，不取检查内容、人员或附件。 */
export async function readDispatchReturnInspections(tx: Reader, scope: { tenantId: string; workspaceId: string },
  orders: { id: string; stockDispositions: { inspectionId: string | null }[] }[]) {
  const wanted = orders.flatMap(order => {
    const counts = new Map<string, number>();
    for (const { inspectionId } of order.stockDispositions) {
      if (inspectionId) counts.set(inspectionId, (counts.get(inspectionId) ?? 0) + 1);
    }
    return [...counts].map(([inspectionId, count]) => ({ orderId: order.id, inspectionId, count }));
  });
  const verified = new Map<string, Inspection>();
  if (!wanted.length) return verified;
  const inspections = await tx.$queryRaw<{ id: string; orderId: string; createdAt: Date; count: number; items: unknown }[]>(sql`
    SELECT i.id,i."orderId",i."createdAt",w.count,i.results#>'{__r1InspectionMeta,returnedItems}' AS items
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w("orderId" text,"inspectionId" text,count integer)
    JOIN rental_inspection_records i ON i.id=w."inspectionId" AND i."orderId"=w."orderId"
      AND i."tenantId"=${scope.tenantId} AND i."workspaceId"=${scope.workspaceId} AND i.stage='return'`);
  for (const row of inspections) {
    const parts = inspectedGoods.safeParse(row.items).data;
    if (!parts || parts.length > 0 && parts.length !== row.count) continue;
    const quantities = new Map(parts.map(part => [part.allocationId, part.quantity]));
    if (quantities.size === parts.length) verified.set(row.id, { orderId: row.orderId, createdAt: row.createdAt, quantities });
  }
  return verified;
}

/** 直接归还没有检查号。整单检查清单为空，分批检查必须逐项落到实收分配，不能用同量的原行代替。 */
export function matchesDispatchIntake(order: IntakeOrder & { inspections: ReadonlyMap<string, Inspection> }, part: Intake,
  allocationId: string, partial: boolean, through: number) {
  if (part.receivedAt < order.createdAt || part.receivedAt > part.createdAt || part.createdAt.getTime() > through) return false;
  if (part.inspectionId === null) return order.permitsDirectReturn;
  const inspection = order.inspections.get(part.inspectionId);
  if (!inspection || inspection.orderId !== order.id || inspection.createdAt < order.createdAt || inspection.createdAt > part.receivedAt) return false;
  return partial ? inspection.quantities.get(allocationId) === part.quantity : inspection.quantities.size === 0;
}

/** 只读已越过的回收站和本次交接。救援、改派和同车其他站不能替换原站清单。 */
async function collectedItems(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[], now: Date) {
  const orders = new Set(orderIds);
  const rows = await tx.$queryRaw<unknown[]>(sql`
    WITH requested AS MATERIALIZED (
      SELECT s."tenantId",s."workspaceId",s."routeId",s."planRevision",s.stop,s."orderId",
        d."locationId",d.revision,d.body->'stop' AS "currentStop"
      FROM rental_dispatch_stops s JOIN rental_dispatch_routes d USING ("tenantId","workspaceId","routeId","planRevision")
      WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s.direction='collection'
        AND s."orderId" IN (SELECT jsonb_array_elements_text(${JSON.stringify([...orders])}::jsonb))
        AND d."isCurrent" AND d.state IN ('en_route','in_review','returning','incident')
    ), handovers AS MATERIALIZED (
      -- 先按派单去重，同车多站只读一遍交接修订。途中换人换车不改变原站次序。
      SELECT t."routeId",t."planRevision",t.revision,t."locationId",t."driverId",t.body,
        row_number() OVER (PARTITION BY t."routeId",t."planRevision" ORDER BY t.revision) AS visit
      FROM (SELECT DISTINCT "tenantId","workspaceId","routeId","planRevision",revision FROM requested) r
      JOIN rental_dispatch_routes t USING ("tenantId","workspaceId","routeId","planRevision")
      WHERE t.revision<=r.revision AND t.body#>>'{command,action}'='handover'
    ), progress AS (
      -- 与 dispatchWarehouseChecks 共用末站实际交接作为实收下界，逐站核序避免跳号与重号抵消。
      SELECT "routeId","planRevision",count(*) AS visited,
        (array_agg(body->>'occurredAt' ORDER BY revision DESC))[1] AS "intakeFrom",
        bool_and((body#>'{command,stop}'=to_jsonb(visit) AND body->'stop'=to_jsonb(visit+1)
          AND body#>>'{command,routeId}'="routeId" AND body#>'{command,expectedRevision}'=to_jsonb(revision-1)
          AND body->>'occurredAt'=body#>>'{command,occurredAt}' AND body->>'operationId'=body#>>'{command,operationId}') IS TRUE) AS sequential
      FROM handovers GROUP BY "routeId","planRevision"
    )
    SELECT s."orderId",s."locationId",h.body->>'occurredAt' AS "collectedAt",h.body#>'{command,goods}' AS goods,
      (p.body#>'{preview,manifest}')->(s.stop-1)->'items' AS items,v."intakeFrom",
      (p.body#>>'{command,action}'='assign' AND p."locationId"=s."locationId" AND h."locationId"=s."locationId"
        AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,kind}'='local'
        AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,orderId}'=s."orderId"
        AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,direction}'='collection'
        AND (p.body#>'{preview,manifest}')->(s.stop-1)->>'orderId'=s."orderId"
        AND v.sequential AND s."currentStop"=to_jsonb(v.visited+1) AND v.visited>=s.stop
        AND h.body->>'recordedBy'=h."driverId"
        AND h.body#>'{command,confirmed}'='true'::jsonb AND nullif(h.body#>>'{command,reference}','') IS NOT NULL
        AND h.body->'originReceipts'=jsonb_build_array(h.body#>>'{command,reference}')) IS TRUE AS verified
    FROM requested s
    JOIN rental_dispatch_routes p ON p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId"
      AND p."routeId"=s."routeId" AND p.revision=s."planRevision"
    LEFT JOIN progress v ON v."routeId"=s."routeId" AND v."planRevision"=s."planRevision"
    LEFT JOIN handovers h ON h."routeId"=s."routeId" AND h."planRevision"=s."planRevision" AND h.visit=s.stop
    WHERE h.visit IS NOT NULL OR v.sequential IS FALSE OR s."currentStop" IS DISTINCT FROM to_jsonb(coalesce(v.visited,0)+1)
    LIMIT ${orders.size + 1}`);
  const result: CollectionItem[] = [];
  for (const row of rows) {
    const received = station.safeParse(row).data;
    if (!received || !orders.delete(received.orderId)) throw pending();
    const { items, goods, orderId, locationId, collectedAt } = received;
    const intakeFrom = Date.parse(received.intakeFrom);
    if (!(Date.parse(collectedAt) <= intakeFrom && intakeFrom <= now.getTime())) throw pending();
    requireDispatchGoods(goods, items, true);
    const start = new Date(collectedAt).toISOString();
    const earliestReceipt = new Date(intakeFrom).toISOString();
    for (const part of items) {
      if (part.quantity > part.sourceQuantity || part.assetId && part.sourceQuantity !== 1) throw pending();
      result.push({ ...part, orderId, locationId, collectedAt: start, intakeFrom: earliestReceipt });
    }
  }
  return result;
}

/** 归还检查可能先于路线关单。原行缩量只认末站交接后、同一次领取拆出的实收处置。 */
async function matchCollections(tx: Reader, tenantId: string, workspaceId: string, items: CollectionItem[], now: Date,
  reservations: Map<string, CollectionHold>, allocations: Map<string, DispatchLoading>) {
  const returnedAt = sql`b.metadata#>>'{returnReceipt,returnedAt}'`;
  // 分批实收后，原分配仍是客户持有的余量，只有拆出的新行能消耗本批实收。
  const outstanding = sql`r.status='fulfilled' AND a.quantity BETWEEN 1 AND r.quantity-r."releasedQuantity"
    AND a.metadata->'returnReceipt' IS NULL AND (a.status='picked_up'
      OR a.status='locked' AND nullif(a.metadata->>'exchangeId','') IS NOT NULL)`;
  const received = new Map<string, ReceivedBatch>();
  const inTransit = new Set<string>();
  const portions = new Map<string, { held: number; received: number }>();
  for (let start = 0; start < items.length; start += 1000) {
    const batch = items.slice(start, start + 1000);
    const rows = await tx.$queryRaw<CollectionRecord[]>(sql`
      SELECT a.id AS "allocationId",r.id AS "reservationId",r."releasedQuantity",r.quantity-r."releasedQuantity" AS remaining,
        a.metadata->'pickupReceipt' AS pickup,o."createdAt" AS "orderCreatedAt",intake.*,
        (o."ruleSnapshot"#>'{fulfillment,returnInspectionRequired}'='false'::jsonb) IS TRUE AS "permitsDirectReturn",
        (a.quantity=w."sourceQuantity" AND ${outstanding}) AS active
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) w("orderId" text,"allocationId" text,"orderLineId" text,
        "itemGroupId" text,"assetId" text,"locationId" text,"intakeFrom" timestamptz,quantity integer,"sourceQuantity" integer)
      JOIN rental_orders o ON o.id=w."orderId" AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
        AND o."fulfillmentMode" IN ('delivery','onsite_delivery') AND coalesce(o."returnLocationId",o."fulfillmentLocationId")=w."locationId"
      JOIN rental_allocations a ON a.id=w."allocationId" AND a."orderId"=o.id AND a."orderLineId"=w."orderLineId"
        AND a."assetId" IS NOT DISTINCT FROM w."assetId" AND (a."itemGroupId"=w."itemGroupId" OR a."itemGroupId" IS NULL AND a."assetId" IS NOT NULL)
      JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."orderId"=o.id
        AND r."locationId"=o."fulfillmentLocationId" AND r."orderLineId"=w."orderLineId" AND r."itemGroupId"=w."itemGroupId"
        AND (r.status='fulfilled' OR r.status='released' AND r."releasedQuantity"=r.quantity)
        AND r."releasedQuantity" BETWEEN 0 AND r.quantity AND (a.metadata->>'locationId' IS NULL OR a.metadata->>'locationId'=r."locationId")
        AND (a.metadata->>'reservationId'=r.id OR a.metadata->>'reservationId' IS NULL AND a."itemGroupId"=r."itemGroupId")
      LEFT JOIN LATERAL (
          SELECT b.id AS "receivedId",d."inspectionId",d."returnBatchKey",d.quantity,d."receivedAt",d."createdAt",
            b.metadata->'returnReceipt' IS NOT NULL AS partial
          FROM rental_allocations b JOIN rental_stock_dispositions d ON d."tenantId"=o."tenantId"
            AND d."workspaceId"=o."workspaceId" AND d."orderId"=o.id AND d."locationId"=w."locationId"
            AND d."dedupeKey"=concat(d."returnBatchKey",':',r.id,':',b.id) AND d.quantity=b.quantity
            AND d."assetId" IS NOT DISTINCT FROM b."assetId" AND d."itemGroupId"=w."itemGroupId"
          WHERE r."releasedQuantity">=w.quantity AND (a.status='returned' OR a.quantity<>w."sourceQuantity")
            AND b."orderId"=o.id AND b."orderLineId"=w."orderLineId" AND b.status='returned' AND b.quantity=w.quantity
            AND (b."itemGroupId"=w."itemGroupId" OR b.id=a.id AND b."itemGroupId" IS NULL AND b.metadata->>'reservationId'=r.id)
            AND b."assetId" IS NOT DISTINCT FROM w."assetId"
            AND b.metadata->'pickupReceipt'=a.metadata->'pickupReceipt'
            AND (b.metadata->>'reservationId' IS NULL OR b.metadata->>'reservationId'=r.id)
            AND (b.metadata->>'locationId' IS NULL OR b.metadata->>'locationId'=r."locationId")
            AND (b.id=a.id AND w.quantity=w."sourceQuantity" OR b.id<>a.id AND a."assetId" IS NULL
              AND a.quantity=w."sourceQuantity"-w.quantity AND ${outstanding})
            -- 整单归还不创建分批凭据；分批归还即使沿用原分配号，也必须对上这一批的实收和余量。
            AND (b.id=a.id AND o.status IN ('settling','completed') AND b.metadata->'returnReceipt' IS NULL
              OR b.metadata#>>'{returnReceipt,sourceAllocationId}'=a.id AND b.metadata#>>'{returnReceipt,batchId}'=d."returnBatchKey"
                AND b.metadata#>>'{returnReceipt,orderLineId}'=w."orderLineId" AND b.metadata#>'{returnReceipt,quantity}'=to_jsonb(w.quantity)
                AND CASE WHEN ${returnedAt} ~ 'T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
                  AND pg_input_is_valid(${returnedAt},'timestamp with time zone') THEN
                  (${returnedAt})::timestamptz BETWEEN w."intakeFrom" AND (d."receivedAt" AT TIME ZONE 'UTC') END)
            AND d."receivedAt">=(w."intakeFrom" AT TIME ZONE 'UTC')
          -- 两份相同数量的实收不能任选一份。外层按分配号核对一对一关系。
          LIMIT 2
      ) intake ON true
      LIMIT ${batch.length + 1}`);
    const byId = new Map(rows.map(row => [row.allocationId, row]));
    if (rows.length !== batch.length || byId.size !== batch.length) throw pending();
    for (const part of batch) {
      const row = byId.get(part.allocationId);
      const pickup = allocationPickupReceiptSchema.safeParse(row?.pickup).data;
      if (!row || !pickup || pickup.sourceAllocationId !== part.allocationId
        || pickup.orderLineId !== part.orderLineId || pickup.quantity < part.sourceQuantity
        || Date.parse(pickup.recordedAt) > Date.parse(part.collectedAt)) throw pending();
      // 同一预占可有多个分配，须和原交接一样按预占累计，跨读取批次也不能复用同一份释放量。
      const total = portions.get(row.reservationId) ?? { held: 0, received: 0 };
      const intake = row.receivedId === null ? 0 : part.quantity;
      total.held += part.sourceQuantity - intake;
      total.received += intake;
      if (total.held > row.remaining || total.received > row.releasedQuantity) throw pending();
      portions.set(row.reservationId, total);
      if (row.receivedId !== null) {
        const order: ReceivedBatch = received.get(part.orderId) ?? { id: part.orderId, createdAt: row.orderCreatedAt,
          permitsDirectReturn: row.permitsDirectReturn, returnBatchKey: row.returnBatchKey, partial: row.partial, stockDispositions: [] };
        if (row.active || !row.returnBatchKey || order.returnBatchKey !== row.returnBatchKey || order.partial !== row.partial
          || order.stockDispositions.length && order.stockDispositions[0].inspectionId !== row.inspectionId) throw pending();
        order.stockDispositions.push({ allocationId: row.receivedId, inspectionId: row.inspectionId,
          receivedAt: row.receivedAt, createdAt: row.createdAt, quantity: row.quantity });
        received.set(part.orderId, order);
        continue;
      }
      if (!row.active) throw pending();
      inTransit.add(part.orderId);
      const hold = reservations.get(row.reservationId) ?? { quantity: 0, remaining: row.remaining, assetIds: new Set<string>(),
        loading: { startAt: part.collectedAt, departed: true, awaitingIntake: true } };
      hold.quantity += part.quantity;
      if (hold.remaining !== row.remaining || hold.quantity > row.remaining || allocations.has(part.allocationId)
        || part.assetId && hold.assetIds.has(part.assetId)) throw pending();
      if (part.assetId) hold.assetIds.add(part.assetId);
      reservations.set(row.reservationId, hold);
      allocations.set(part.allocationId, hold.loading);
    }
  }
  // 同站清单可横跨多个读取批次。原动作一次接收此站全部份额，检查对的是实收拆行号。
  const inspections = await readDispatchReturnInspections(tx, { tenantId, workspaceId }, [...received.values()]);
  for (const order of received.values()) {
    const source = { ...order, inspections };
    if (inTransit.has(order.id) || order.stockDispositions.some(part =>
      !matchesDispatchIntake(source, part, part.allocationId, order.partial, now.getTime()))) throw pending();
  }
}

/** 仅查询涉及的原单。按订单和清单项分别分批，避免套装、散件多条预占反复读取同一趟交接。 */
export async function readDispatchCollections(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[], now: Date) {
  const reservations = new Map<string, CollectionHold>();
  const allocations = new Map<string, DispatchLoading>();
  const orders = [...new Set(orderIds)];
  for (let start = 0; start < orders.length; start += 500) {
    const items = await collectedItems(tx, tenantId, workspaceId, orders.slice(start, start + 500), now);
    await matchCollections(tx, tenantId, workspaceId, items, now, reservations, allocations);
  }
  return { reservations, allocations };
}
