/** 人工排程的试算与正式派单共用一次裁定。正式写入在串行化事务中重读人车和原单，
 * 已出发路线不能靠预计回仓释放，运输排班也不代替订单库存、服务容量或实收。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { matchesRentalCategoryCode } from "./category-identity";
import { evaluateDeliveryServiceArea } from "./client-delivery-service-area";
import { dispatchCalendar } from "./postgres-dispatch-calendar";
import { checkDispatchInventory, type DispatchCargo } from "./postgres-dispatch-inventory";
import { collectionBasis, dispatchOrders, localDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchClock, dispatchResourceVersion, readDispatchRoute, routeConflict, type StoredRoute } from "./postgres-dispatch-storage";
import { readRentalFulfillmentAdmission } from "./postgres-fulfillment-admission";
import { requestFingerprint } from "./postgres-idempotency";
import { checkDriver, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import { dispatchLoad, requireDispatchGoods } from "./transport-dispatch-load";
import type { DispatchAssessment, DispatchAssignment, DispatchCancellation, DispatchDecision, DispatchPlan, DispatchPreview } from "./transport-dispatch";

/** 同一租户下同一人员或同一运力即使跨空间也不能重叠，只给出冲突类型。
 * 排程按半开区间；已经出发且超时、或中途异常的在途任务，必须等到真实交接。 */
export async function checkDispatchOccupancy(tx: DispatchTx, actor: DispatchActor, plan: DispatchPlan, end: string, departing: boolean) {
  const { tenantId, workspaceId } = actor;
  const [conflict] = await tx.$queryRaw<{ driver: boolean; capacity: boolean }[]>(sql`
    SELECT ("driverId"=${plan.driverId} OR body#>>'{command,action}'='relief_assign'
        AND body#>>'{command,plan,driverId}'=${plan.driverId}) AS driver,
      ("capacityId"=${plan.capacityId} OR body#>>'{command,action}'='relief_assign'
        AND body#>>'{command,plan,capacityId}'=${plan.capacityId}) AS capacity
    FROM rental_dispatch_routes
    WHERE "tenantId"=${tenantId} AND "isCurrent" AND ("workspaceId"<>${workspaceId} OR "routeId"<>${plan.routeId})
      AND state NOT IN ('cancelled','completed','declined') AND (
        ("driverId"=${plan.driverId} OR "capacityId"=${plan.capacityId})
          AND ("startsAt"<${new Date(end)} AND "endsAt">${new Date(plan.startsAt)} OR state='incident'
            OR state IN ('en_route','in_review','returning') AND (${departing} OR "endsAt"<=clock_timestamp()))
        OR body#>>'{command,action}'='relief_assign'
          AND (body#>>'{command,plan,driverId}'=${plan.driverId} OR body#>>'{command,plan,capacityId}'=${plan.capacityId})
          AND (body#>>'{command,plan,startsAt}')::timestamptz<${new Date(end)}
          AND ((body#>>'{reliefPreview,endsAt}')::timestamptz>${new Date(plan.startsAt)}
            OR (body#>>'{reliefPreview,endsAt}')::timestamptz<=clock_timestamp())) LIMIT 1`);
  if (conflict) throw new ConflictException(conflict.driver ? "人员在该时段已有任务或尚未回仓" : "运力在该时段已占用或尚未回仓");
  if (departing) {
    // 实际交接允许补登，已办完的其他路线也须核原执行区间。接管分段按原修订衔接，不把预计结束作为释放。
    const [executed] = await tx.$queryRaw<{ driver: boolean }[]>(sql`
      SELECT (e."driverId"=${plan.driverId}) AS driver FROM rental_dispatch_routes e
      JOIN LATERAL (
        SELECT (r.body->>'occurredAt')::timestamptz AS released FROM rental_dispatch_routes r
        WHERE r."tenantId"=e."tenantId" AND r."workspaceId"=e."workspaceId" AND r."routeId"=e."routeId"
          AND r."planRevision"=e."planRevision" AND r.revision>e.revision
          AND r.body#>>'{command,action}' IN ('relief_accept','warehouse','receive_return')
        ORDER BY r.revision LIMIT 1
      ) ended ON TRUE
      WHERE e."tenantId"=${tenantId} AND (e."workspaceId"<>${workspaceId} OR e."routeId"<>${plan.routeId})
        AND (e."driverId"=${plan.driverId} OR e."capacityId"=${plan.capacityId})
        AND e.body#>>'{command,action}' IN ('depart','relief_accept')
        AND (e.body->>'occurredAt')::timestamptz<${new Date(end)} AND ended.released>${new Date(plan.startsAt)}
      LIMIT 1`);
    if (executed) throw new ConflictException(executed.driver ? "人员实际交接时段与原已执行任务重叠" : "运力实际交接时段与原已执行任务重叠");
  }
  if (!plan.stops.length) return;

  // 同一方向不能同时派两趟。已结回收站在原来源里逐批核过实收，只可续排同向余量，不能跨方向复用服务。
  const sources = plan.stops.map(({ source }) => sql`(${source.orderId}::text,${source.direction}::text,${source.occurrenceId}::text)`);
  const busy = await tx.$queryRaw<{ stop: number }[]>(sql`
    SELECT s.stop FROM (VALUES ${join(sources)}) AS wanted(id,direction,occurrence)
    JOIN rental_dispatch_stops s ON s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."orderId"=wanted.id
    JOIN rental_dispatch_routes r ON r."tenantId"=s."tenantId" AND r."workspaceId"=s."workspaceId" AND r."routeId"=s."routeId"
      AND r."planRevision"=s."planRevision" AND r."isCurrent"
    JOIN rental_dispatch_routes p ON p."tenantId"=s."tenantId" AND p."workspaceId"=s."workspaceId" AND p."routeId"=s."routeId"
      AND p.revision=s."planRevision"
    WHERE r."routeId"<>${plan.routeId} AND r.state<>'declined'
      AND (s.direction=wanted.direction AND r.state NOT IN ('completed','cancelled')
        OR wanted.occurrence IS NOT NULL AND (p.body#>'{command,plan,stops}')->(s.stop-1)#>>'{source,occurrenceId}'=wanted.occurrence
          AND (s.direction<>'collection' OR wanted.direction<>'collection')
          AND (r.state<>'cancelled' OR s.stop < (r.body->>'stop')::integer))
    LIMIT 1`);
  if (busy.length) throw new ConflictException("本次原交接或服务发生项已有调度任务，请沿原任务核对");
}

/** 原配货与容量仍由订单域写入。确认时以固定顺序锁住所选原单和服务依据，避免到提交前被撤回。 */
export async function holdDispatchSources(tx: DispatchTx, actor: DispatchActor, orderIds: string[], receiptIds: string[]) {
  const { tenantId, workspaceId } = actor;
  const orders = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_orders
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(orderIds)}) ORDER BY id FOR SHARE`);
  if (orders.length !== orderIds.length) throw routeConflict();
  if (!receiptIds.length) return;
  const receipts = await tx.$queryRaw<{ id: string }[]>(sql`SELECT r.id FROM rental_service_reservations r
    JOIN rental_service_capacities c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId" AND c.id=r."capacityId"
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.id IN (${join(receiptIds)})
    ORDER BY c.id,r.id FOR SHARE OF r,c`);
  if (receipts.length !== receiptIds.length) throw routeConflict();
}

type DispatchConfirmation = { route: StoredRoute } & ({ acceptedAt: string } | { departureAt: string });

/** 接单登记前不能算装车。出发时还须扣掉前趟实际占用，已回仓的路线此时已不在排程冲突集合内。 */
async function loadingWindow(tx: DispatchTx, actor: DispatchActor, confirmation: DispatchConfirmation) {
  const { plan, recordedAt } = confirmation.route;
  const first = plan.stops[0];
  const latest = Date.parse(first.arrivalAt) - first.travelMinutes * 60000;
  const accepted = Date.parse("acceptedAt" in confirmation ? confirmation.acceptedAt : recordedAt);
  let from = Math.max(Date.parse(plan.startsAt), accepted);
  let departure = latest;
  if ("departureAt" in confirmation) {
    departure = Date.parse(confirmation.departureAt);
    // 正常回仓和中止后实物退回都会释放人车。只看最后的实际时点，不向当前办理人投影其他路线。
    const [last] = await tx.$queryRaw<{ returnedAt: Date | null }[]>(sql`
      SELECT "returnedAt" FROM (
      SELECT (body->>'occurredAt')::timestamptz AS "returnedAt" FROM rental_dispatch_routes
      WHERE "tenantId"=${actor.tenantId} AND "isCurrent" AND ("driverId"=${plan.driverId} OR "capacityId"=${plan.capacityId})
        AND (state='completed' OR state='cancelled' AND body#>>'{command,action}'='receive_return')
      UNION ALL SELECT (body#>>'{execution,acceptedAt}')::timestamptz AS "returnedAt" FROM rental_dispatch_routes
      WHERE "tenantId"=${actor.tenantId} AND body#>>'{command,action}'='relief_accept'
        AND (body#>>'{execution,fromDriverId}'=${plan.driverId} AND "driverId"<>${plan.driverId}
          OR body#>>'{execution,fromCapacityId}'=${plan.capacityId} AND "capacityId"<>${plan.capacityId})) released
      ORDER BY "returnedAt" DESC NULLS FIRST LIMIT 1`);
    if (last) {
      if (!last.returnedAt) throw new ConflictException("前趟回仓时点待核，暂不能确认装车");
      from = Math.max(from, last.returnedAt.getTime());
    }
  }
  const to = from + plan.loadingMinutes * 60000;
  if (!Number.isFinite(to) || to > departure || departure > latest)
    throw new ConflictException("接单及前趟回仓后未留足装车或首站行驶缓冲，请重新核对排程");
  return { from, to };
}

export async function assessDispatch(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  input: DispatchAssessment | DispatchAssignment, confirmation?: DispatchConfirmation) {
  const { plan, expectedRevision } = input;
  const { tenantId, workspaceId } = actor;
  const executing = confirmation?.route;
  actor.site(plan.locationId);
  const current = executing ?? await readDispatchRoute(tx, actor, plan.routeId);
  if ((current?.revision ?? 0) !== expectedRevision || expectedRevision >= 2147483647
    || current && (current.plan.locationId !== plan.locationId || !["assigned", "accepted", "declined"].includes(current.state)))
    throw routeConflict();
  const driver = await dispatchResourceVersion(tx, actor, { kind: "driver", id: plan.driverId });
  const capacity = await dispatchResourceVersion(tx, actor, { kind: "capacity", id: plan.capacityId });
  if (driver?.resource.kind !== "driver" || driver.revision !== plan.driverRevision
    || capacity?.resource.kind !== "capacity" || capacity.revision !== plan.capacityRevision) throw routeConflict();
  const { visits, ...journey } = dispatchLoad(plan, driver.resource, capacity.resource);
  if (confirmation) {
    const loading = await loadingWindow(tx, actor, confirmation);
    // 余量允许晚装车时，原时段和推迟后所需的完整时段都须可办。保留原站序和人工核定的行驶时间。
    if (loading.from > visits[0].from) visits.push(loading);
  }
  const orderIds = plan.stops.map(item => item.source.orderId);
  const orders = await dispatchOrders(tx, actor, plan.stops.map(stop => stop.source));
  const { definition, categoryVersionId, adoptionRevision } = await services.foundation.categories.forWorkspace(tenantId, workspaceId, tx);
  const category = definition.code;
  if (![driver.resource, capacity.resource].every(resource => resource.categories.some(code => matchesRentalCategoryCode(code, category))))
    throw new ConflictException("人员或运力未核定本次货类");
  const calendar = await dispatchCalendar(tx, actor, category, visits);
  const sites = new Set([plan.locationId]);
  const capabilities = new Set<"return" | "delivery">();
  const cargo = new Map<string, DispatchCargo>();
  const manifest: NonNullable<DispatchPreview["manifest"]> = [];
  const receipts: string[] = [];
  const claimed = new Map<string, number>();
  for (const [index, stop] of plan.stops.entries()) {
    const order = orders.get(stop.source.orderId)!;
    const { origin, destination, place, reservation, period, appointmentHash } = localDispatchOrigin(actor, order, stop.source);
    if (origin.gaps.length) throw new ConflictException(`第${index + 1}站：${origin.gaps[0]}`);
    if (origin.sourceHash !== stop.sourceHash || place !== plan.locationId || !destination || !appointmentHash
      || !matchesRentalCategoryCode(order.categoryCode, category) || !calendar.fulfillment.enabledModes.includes(order.fulfillmentMode))
      throw new ConflictException(`第${index + 1}站原单、地点或履约方式已变化，请重查来源`);
    const send = stop.source.direction === "outbound";
    requireDispatchGoods(stop.goods, origin.items, send);
    if (reservation) {
      const { capacity, quantity } = reservation;
      const total = (claimed.get(capacity.id) ?? 0) + quantity;
      if (total > capacity.usedQuantity) throw new ConflictException("本路线的原配送服务合计超过已确认容量");
      claimed.set(capacity.id, total);
      receipts.push(reservation.id);
    }
    capabilities.add(send ? "delivery" : "return");
    origin.locationIds.forEach(id => sites.add(id));
    const visit = visits[index + 1];
    if (!origin.windowStart || !origin.windowEnd || visit.from < Date.parse(origin.windowStart)
      || (stop.source.occurrenceId ? visit.to > Date.parse(origin.windowEnd) : visit.from !== Date.parse(origin.windowEnd)))
      throw new ConflictException(`第${index + 1}站与原预约时点或配送服务时段不符`);
    const items = new Map(origin.items.map(item => [item.allocationId, item]));
    const freezeCollection = !send && (!executing || executing.preview.manifest?.[index]?.collectionHash);
    manifest.push({ orderId: order.id, orderStatus: origin.status, appointmentHash, windowStart: origin.windowStart, windowEnd: origin.windowEnd,
      ...(freezeCollection && { collectionHash: collectionBasis(order, stop.goods, appointmentHash, reservation) }),
      items: stop.goods.map(({ allocationId, quantity }) => {
        const original = items.get(allocationId)!;
        return { ...original, quantity, sourceQuantity: original.quantity };
      }) });
    const point = destination.kind === "tenant_location" ? destination.locationId : undefined;
    const driverAreas = driver.resource.areas.filter(area => area.locationId === point);
    const capacityAreas = capacity.resource.areas.filter(area => area.locationId === point);
    const region = destination.kind === "customer_address" ? destination.region : driverAreas[0];
    if (!region || !evaluateDeliveryServiceArea(calendar.fulfillment.deliveryServiceArea, region).allowed
      || !evaluateDeliveryServiceArea({ mode: "allowlist", areas: driverAreas }, region).allowed
      || !evaluateDeliveryServiceArea({ mode: "allowlist", areas: capacityAreas }, region).allowed)
      throw new ConflictException(`第${index + 1}站超出门店、人员或运力服务区域`);
    if (!send) continue;
    if (!period) throw new ConflictException("缺少本次送出实物的原占用时段");
    const start = Math.min(Date.parse(plan.startsAt), Date.parse(period.startAt));
    const end = Math.max(visit.to, Date.parse(period.endAt));
    cargo.set(order.id, { order, items: origin.items, period: { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() } });
  }
  const writing = !!executing || "action" in input;
  await checkDriver(tx, actor, services, plan.driverId, sites, orderIds, writing);
  await readRentalFulfillmentAdmission(tx, tenantId, workspaceId, [...capabilities].map(capability => ({ locationId: plan.locationId, capability })));
  if (writing) await holdDispatchSources(tx, actor, orderIds, receipts);
  await checkDispatchInventory(tx, actor, services, plan.locationId, cargo, writing);
  await checkDispatchOccupancy(tx, actor, plan, journey.endsAt, executing?.state === "accepted");
  if (!executing && Date.parse(plan.startsAt) < Date.parse(await dispatchClock(tx))) throw new ConflictException("计划装车时点已过，请重新排程");
  // 对比装车前的实际版本。接单、出发本身不改变原派单时的来源或原计划修订。
  const planHash = requestFingerprint({ tenantId, workspaceId, plan, version: executing?.planRevision ?? expectedRevision + 1,
    categoryVersionId, adoptionRevision, calendar, journey, driver, capacity, manifest });
  return { current, preview: { planHash, timeZone: calendar.timeZone, manifest, ...journey, travelSource: "manual" as const } };
}

export async function prepareAssignment(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  command: DispatchAssignment): Promise<StoredRoute> {
  const { plan, operationId, expectedRevision } = command;
  const { preview, current: previous } = await assessDispatch(tx, actor, services, command);
  if (preview.planHash !== command.planHash) throw new ConflictException("试排与当前依据不符，请重新核对排程");
  const revision = expectedRevision + 1, recordedAt = await dispatchClock(tx);
  return { routeId: plan.routeId, revision, planRevision: revision, state: "assigned", stop: 1, plan, preview,
    createdBy: previous?.createdBy ?? actor.userId, recordedBy: actor.userId, recordedAt, occurredAt: recordedAt,
    command, operationId, originReceipts: [] };
}

export async function prepareDecision(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, current: StoredRoute,
  command: DispatchDecision | DispatchCancellation): Promise<StoredRoute> {
  const { action, expectedRevision, occurredAt, operationId } = command;
  if (action !== "cancel" && current.plan.driverId !== actor.userId) throw new ForbiddenException("仅本次获派人员可以接单或拒单");
  if (current.revision !== expectedRevision || expectedRevision >= 2147483647 || (action === "cancel"
    ? !["assigned", "accepted", "declined"].includes(current.state) : current.state !== "assigned")) throw routeConflict();
  const recordedAt = await dispatchClock(tx);
  if (Date.parse(occurredAt) < Date.parse(current.occurredAt) || Date.parse(occurredAt) > Date.parse(recordedAt))
    throw new ConflictException("办理时点须在原派单事件与本次实际登记之间");
  if (action === "accept") {
    const { preview } = await assessDispatch(tx, actor, services, { plan: current.plan, expectedRevision },
      { route: current, acceptedAt: recordedAt });
    if (preview.planHash !== current.preview.planHash) throw new ConflictException("原排程依据已变更，请重新派单");
  }
  return { ...current, revision: expectedRevision + 1, recordedBy: actor.userId, command, operationId, recordedAt, occurredAt,
    state: action === "cancel" ? "cancelled" : action === "accept" ? "accepted" : "declined" };
}
