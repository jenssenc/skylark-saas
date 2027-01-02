/** 自营送取与承运只扩展原预占的时间。原派单和承运交接均不生成第二份数量或实物占用。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { ASSET_PROFILE_ID_PATTERN } from "./asset-operating-profile";
import { carrierBillableWindow, carrierHandoverMatchesOrder, carrierShipmentInventoryMutationBlocked, rentalOrderDueAt } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, type RentalCarrierShipmentEventType, type RentalRuleConfig } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { reservedRentalPeriod, type DispatchLoading } from "./occupancy";
import { readDispatchCollections, type CollectionHold } from "./postgres-dispatch-collection-occupancy";
import type { DispatchLocal, DispatchRoute } from "./transport-dispatch";

type Reader = Pick<RentalCoreFactTransaction, "$queryRaw">;
export const isLocalDelivery = (mode: string) => mode === "delivery" || mode === "onsite_delivery";

// 改派后只取新的计划。拒单、取消和已回仓不占装车时段，预计结束不能代替真实交接。
const activeStops = sql`FROM rental_dispatch_stops s JOIN rental_dispatch_routes d
    ON d."tenantId"=s."tenantId" AND d."workspaceId"=s."workspaceId" AND d."routeId"=s."routeId"
      AND d."planRevision"=s."planRevision" AND d."isCurrent"`;
export const activeDispatchStates = sql`('assigned','accepted','en_route','in_review','returning','incident')`;
const occupied = sql`${activeStops} WHERE d.state IN ${activeDispatchStates}`;
const loads = sql`${occupied} AND s.direction='outbound'`;

/** 候补先筛时间窗，装车早于原取货缓冲或出发后延误的原预占也必须入选。 */
export const outgoingDispatchForOrder = sql`EXISTS (SELECT 1 ${loads}
  AND s."tenantId"=o."tenantId" AND s."workspaceId"=o."workspaceId" AND s."orderId"=o.id)`;
export const collectionDispatchForOrder = sql`EXISTS (SELECT 1 ${occupied} AND s.direction='collection'
  AND s."tenantId"=o."tenantId" AND s."workspaceId"=o."workspaceId" AND s."orderId"=o.id)`;

/** 与待派目录共用当前计划和方向口径。两条足以识别冲突，完整路线读权由调用者复核。 */
export function readDispatchDirectionOccupancy(tx: Reader, tenantId: string, workspaceId: string,
  orderId: string, direction: DispatchLocal["direction"]) {
  return tx.$queryRaw<Array<{ routeId: string; revision: number; planRevision: number; stop: number;
    state: DispatchRoute["state"] }>>(sql`SELECT d."routeId",d.revision,d."planRevision",s.stop,d.state ${occupied}
    AND s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=${orderId}
    AND s.direction=${direction} ORDER BY d."routeId",s.stop LIMIT 2`);
}

/** 更正持有原订单排他锁，派单持有同一原单共享锁，两条写入均在 Serializable 事务重核。 */
export async function assertDispatchAppointmentMutable(tx: Reader, tenantId: string, workspaceId: string,
  orderId: string, direction: DispatchLocal["direction"]) {
  if ((await readDispatchDirectionOccupancy(tx, tenantId, workspaceId, orderId, direction)).length)
    throw new ConflictException("原方向已有调度安排，请先沿原任务改派、取消未出发安排或完成实物交回，再准备更正");
}

export async function readDispatchLoads(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[]) {
  const byOrder = new Map<string, DispatchLoading>();
  if (!orderIds.length) return byOrder;
  const ids = [...new Set(orderIds)];
  // 异常中止时，未交付的货仍在车上。前站已交接的货继续沿原订单，不随其余站延长占用。
  const rows = await tx.$queryRaw<Array<{ orderId: string; startsAt: Date; departed: boolean; awaitingIntake: boolean }>>(sql`
    SELECT s."orderId",(SELECT p."startsAt" FROM rental_dispatch_routes p
      WHERE p."tenantId"=d."tenantId" AND p."workspaceId"=d."workspaceId" AND p."routeId"=d."routeId"
        AND p.revision=d."planRevision") AS "startsAt",d.state NOT IN ('assigned','accepted') AS departed,
      d.state IN ('incident','returning') AND s.stop >= (d.body->>'stop')::integer AS "awaitingIntake" ${loads}
      AND s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId}
      AND s."orderId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) LIMIT ${ids.length + 1}`);
  for (const row of rows) {
    if (byOrder.has(row.orderId) || !Number.isFinite(row.startsAt.getTime()) || typeof row.awaitingIntake !== "boolean")
      throw new ServiceUnavailableException("同一订单的装车安排或在途依据待核");
    byOrder.set(row.orderId, { startAt: row.startsAt.toISOString(), departed: row.departed, awaitingIntake: row.awaitingIntake });
  }
  return byOrder;
}

// e 是同一租户、空间和观察截止内的原里程碑。只对照本方向唯一的发运或交寄，后续错单不抹去起点。
const parcelStart = sql`FILTER (WHERE e.type IN ('outbound_dispatched','customer_handoff'))
  OVER (PARTITION BY e."orderId",(e.type IN ('customer_handoff','warehouse_received')))`;
export const matchesCarrierParcel = sql`(e."carrierName" ~ '[^[:space:]]' AND e."trackingNumber" ~ '[^[:space:]]'
  AND count(*) ${parcelStart}=1 AND e."carrierName"=min(e."carrierName") ${parcelStart}
  AND e."trackingNumber"=min(e."trackingNumber") ${parcelStart}
  AND e."occurredAt">=min(e."occurredAt") ${parcelStart}) IS TRUE`;

// 登记按每个凭据号校验，未限制为 50 份。数据库核完整数组，历史和库存只取结论，文件读权沿原入口。
export const carrierParcelEvidence = sql`(${matchesCarrierParcel} AND (
  SELECT count(*)>0 AND count(DISTINCT proof.value)=count(*)
    AND bool_and(jsonb_typeof(proof.value)='string' AND (proof.value #>> '{}') ~ ${ASSET_PROFILE_ID_PATTERN})
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e."evidenceFileAssetIds")='array'
    THEN e."evidenceFileAssetIds" END) AS proof(value))) IS TRUE`;

/** 按原单批核发运至仓收的交接。库存与原单资源变更共用同一判定，不传出运单号或凭证内容。 */
async function carrierInventoryEvidence(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[], now: Date,
  reservationEnds?: ReadonlyMap<string, number | undefined>) {
  type Order = { orderId: string; status: string; fulfillmentMode: string; startAt: Date; endAt: Date; effectiveEndAt: Date | null;
    actualRentalStartAt: Date | null; carrierRentalDueAt: Date | null };
  type Event = Order & { type: RentalCarrierShipmentEventType; occurredAt: Date; verified: boolean;
    signing: boolean };
  const pending = new Map<string, DispatchLoading>();
  const byOrder = new Map<string, Event[]>();
  if (!orderIds.length) return { pending, byOrder };
  const orders = [...new Set(orderIds)];
  const rows = await tx.$queryRaw<Array<Event | (Order & { type: null })>>(sql`
    SELECT o.id AS "orderId",o.status::text AS status,e.type,e."occurredAt",o."actualRentalStartAt",o."carrierRentalDueAt",
      o."fulfillmentMode",o."startAt",o."endAt",o."effectiveEndAt",
      -- 领取检查先插入签收事件，再锁库存复核平移后的租期，最后保存起租。只识别本事务写入的这一笔。
      (e.type='customer_signed' AND o.status='ready_for_pickup' AND o."actualRentalStartAt" IS NULL
        AND e.xmin=pg_current_xact_id_if_assigned()::xid) IS TRUE AS signing,
      ${carrierParcelEvidence} AS verified
    FROM rental_orders o LEFT JOIN rental_carrier_shipment_events e ON o.id=e."orderId"
      AND o."tenantId"=e."tenantId" AND o."workspaceId"=e."workspaceId"
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o."fulfillmentMode"='carrier_shipping'
      AND o.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(orders)}::jsonb))
    LIMIT ${orders.length * RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length + 1}`);
  for (const row of rows) {
    if (row.type === null) {
      if (row.actualRentalStartAt || row.carrierRentalDueAt || ["renting", "return_inspection", "settling", "completed"].includes(row.status))
        throw new ServiceUnavailableException("承运实际起租缺少原签收依据");
      byOrder.set(row.orderId, []);
      continue;
    }
    const events = byOrder.get(row.orderId) ?? [];
    if (!RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.includes(row.type) || !row.verified
      || !Number.isFinite(row.occurredAt.getTime()) || row.occurredAt > now)
      throw new ServiceUnavailableException("承运包裹、交接时间或凭据无法核对");
    if (events.some(event => event.type === row.type)) throw new ServiceUnavailableException("承运出入库依据重复");
    events.push(row);
    byOrder.set(row.orderId, events);
  }
  if (byOrder.size !== orders.length) throw new ServiceUnavailableException("承运原单与库存范围不一致");
  for (const [id, events] of byOrder) {
    if (!events.length) continue;
    const sent = events.find(event => event.type === "outbound_dispatched");
    const signature = events.find(event => event.type === "customer_signed");
    const signed = signature?.occurredAt;
    const handoff = events.find(event => event.type === "customer_handoff")?.occurredAt;
    const received = events.find(event => event.type === "warehouse_received")?.occurredAt;
    if (!sent || !carrierHandoverMatchesOrder(sent, !!received)
      || !signature?.signing && signed?.getTime() !== sent.actualRentalStartAt?.getTime() || signed && signed < sent.occurredAt
      || handoff && (!signed || signature?.signing || !carrierBillableWindow({ signedAt: signed, handoffAt: handoff }))
      || received && (!handoff || received < handoff))
      throw new ServiceUnavailableException("承运出入库交接依据不完整");
    if (!carrierShipmentInventoryMutationBlocked(events)) continue;
    // 只有已签收仍在租的订单才按截止排后单。签收事务尚未保存起租，交寄后也须等实收。
    const awaitingIntake = !signature || signature.signing || !!handoff;
    const until = reservationEnds?.get(id);
    // 与保存预占共用续租截止及旧单租长平移，不能让签收前的旧预占提前放货。
    if (!awaitingIntake && until !== undefined && (!signed || until <= signed.getTime() || until !== Date.parse(rentalOrderDueAt(sent))))
      throw new ServiceUnavailableException("承运原预占与签收后的实际租期不一致，请核对原单");
    pending.set(id, { startAt: sent.occurredAt.toISOString(), departed: true, awaitingIntake });
  }
  return { pending, byOrder };
}

export async function readCarrierLoads(tx: Reader, tenantId: string, workspaceId: string, orderIds: string[], now: Date,
  reservationEnds?: ReadonlyMap<string, number | undefined>) {
  return (await carrierInventoryEvidence(tx, tenantId, workspaceId, orderIds, now, reservationEnds)).pending;
}

/** 取消、爽约和改配仍由原订单裁定。只有核到同一退件的完整交接才能把仓收交给原放行规则。 */
export async function readCarrierResourceEvents(tx: Reader, tenantId: string, workspaceId: string, orderId: string) {
  const { byOrder } = await carrierInventoryEvidence(tx, tenantId, workspaceId, [orderId], new Date());
  return byOrder.get(orderId)!.map(event => event.type);
}

/** 交寄清单随原交寄事务写入，仓收检查在验收事件写入前进行。这两处都须核到同一完整的在途退件。 */
export async function assertCarrierAwaitingIntake(tx: Reader, tenantId: string, workspaceId: string, orderId: string) {
  const events = await readCarrierResourceEvents(tx, tenantId, workspaceId, orderId);
  if (!events.includes("customer_handoff") || events.includes("warehouse_received"))
    throw new ConflictException("承运原单缺少可核的本次交寄或已经实收，请核对原交接");
}

export type SupplyReservation = {
  id: string; status: string; quantity: number; releasedQuantity: number; startAt: Date; endAt: Date;
  order: { id: string; fulfillmentMode: string; ruleSnapshot: unknown };
};

/** 查货、装车、落单复核和排班共用未释放的原预占。单件跨店前后单也只查一次交接。 */
export async function readReservationLoads(tx: Reader, tenantId: string, workspaceId: string, now: Date,
  rows: readonly SupplyReservation[], assignments: readonly { orderId: string; fulfillmentMode: string; fulfilled: boolean; endAt?: Date | null }[] = [],
  replanned?: ReadonlySet<string>) {
  const local = new Set<string>(), returning = new Set<string>();
  const shipping = new Map<string, number | undefined>();
  const includeCarrier = (id: string, endAt?: Date | null) => {
    const prior = shipping.get(id);
    if (prior !== undefined && endAt && prior !== endAt.getTime())
      throw new ServiceUnavailableException("同一承运原单的预占截止不一致，请核对原分配");
    shipping.set(id, endAt?.getTime() ?? prior);
  };
  for (const { order, status, quantity, releasedQuantity, endAt } of rows) {
    if (quantity === releasedQuantity) continue;
    if (order.fulfillmentMode === "carrier_shipping") includeCarrier(order.id, endAt);
    else if (status === "CONFIRMED" && isLocalDelivery(order.fulfillmentMode)) local.add(order.id);
    else if (status === "FULFILLED" && isLocalDelivery(order.fulfillmentMode)) returning.add(order.id);
  }
  for (const row of assignments) {
    if (row.fulfillmentMode === "carrier_shipping") includeCarrier(row.orderId, row.endAt);
    else if (isLocalDelivery(row.fulfillmentMode)) (row.fulfilled ? returning : local).add(row.orderId);
  }
  // 重排只替换本次送出的装车起点，不能抹掉另一方向已经办理的接收。
  if (replanned) for (const id of replanned) local.delete(id);
  const [loads, carriers, collected] = await Promise.all([
    readDispatchLoads(tx, tenantId, workspaceId, [...local]),
    readCarrierLoads(tx, tenantId, workspaceId, [...shipping.keys()], now, shipping),
    readDispatchCollections(tx, tenantId, workspaceId, [...returning], now)
  ]);
  for (const [id, load] of carriers) loads.set(id, load);
  return { loads, collections: collected.reservations, collectedAllocations: collected.allocations };
}

/** 回收可以只提走同一预占的一部分。按实物和数量分开原占用，仍在客户手中的余量沿原租期及周转。 */
export function reservationPeriods(row: SupplyReservation, now: Date, observed: {
  loads: ReadonlyMap<string, DispatchLoading>; collections: ReadonlyMap<string, CollectionHold>;
}, assigned?: string[]) {
  const quantity = row.quantity - row.releasedQuantity;
  if (!Number.isSafeInteger(row.quantity) || !Number.isSafeInteger(row.releasedQuantity)
    || row.quantity <= 0 || row.releasedQuantity < 0 || quantity < 0 || (assigned?.length ?? 0) > quantity)
    throw new ServiceUnavailableException("原预占、释放份额与单件分配数量无法对平");
  if (quantity > 0 && !(row.startAt < row.endAt))
    throw new ServiceUnavailableException("未释放的原预占缺少有效占用时段");
  const start = row.startAt.toISOString(), end = row.endAt.toISOString();
  const part = (count: number, assetIds: string[], loading?: DispatchLoading) => ({
    quantity: count, assetIds, loading,
    period: reservedRentalPeriod(start, end, row.status, row.order.ruleSnapshot as RentalRuleConfig, now, loading)
  });
  const held = observed.collections.get(row.id);
  if (!held) return [part(quantity, assigned ?? [], observed.loads.get(row.order.id))];
  const rest = quantity - held.quantity;
  const remaining = assigned?.filter(id => !held.assetIds.has(id)) ?? [];
  if (row.status !== "FULFILLED" || held.remaining !== quantity || rest < 0 || remaining.length > rest
    || held.assetIds.size > 0 && held.assetIds.size !== held.quantity
    || assigned && assigned.length - remaining.length !== held.assetIds.size)
    throw new ServiceUnavailableException("回收在途数量或实物与原预占不符，请核对原交接");
  const parts = [part(held.quantity, [...held.assetIds], held.loading)];
  if (rest) parts.push(part(rest, remaining));
  return parts;
}

/** 取消、换货等原动作已持有订单行锁，出发后的实物先沿原路线交接或退回。配送更正另核当前方向的全部有效安排。 */
export async function assertDispatchResourcesMutable(tx: Reader, tenantId: string, workspaceId: string, orderId: string,
  occurrenceId?: string) {
  const scope = occurrenceId === undefined ? sql`s.direction='outbound'` : sql`EXISTS (
    SELECT 1 FROM rental_dispatch_routes p WHERE p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId"
      AND p."routeId"=s."routeId" AND p.revision=s."planRevision"
      AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,occurrenceId}'=${occurrenceId})`;
  // 出发与取消在订单锁上串行。到场会轮换当前修订，按同一语句快照读，避免等待旧修订后漏掉新行。
  const [active] = await tx.$queryRaw<{ stop: number }[]>(sql`SELECT s.stop ${activeStops}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=${orderId}
      AND d.state IN ('en_route','in_review','returning','incident') AND ${scope} LIMIT 1`);
  if (active) throw new ConflictException("已装车出发，须先核对原交接或完成实物退回，不能取消、爽约、改配或释放本次服务容量");
}
