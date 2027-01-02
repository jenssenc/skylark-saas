/** 故障救援复用原路线、原货物和排班。安排只预留接管资源，接收人实物确认后才变更当前责任。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { matchesRentalCategoryCode } from "./category-identity";
import { evaluateDeliveryServiceArea } from "./client-delivery-service-area";
import { dispatchLoad, requireDispatchGoods } from "./transport-dispatch-load";
import { dispatchBackhaul, dispatchRouteResources, type DispatchReliefAssessment, type DispatchReliefCommand,
  type DispatchReliefPreview } from "./transport-dispatch-relief";
import { checkDriver, type DispatchActor, type DispatchServices, type DispatchTx } from "./transport-dispatch-access";
import type { DispatchPlan, TransportLoad } from "./transport-dispatch";
import { checkDispatchOccupancy, holdDispatchSources } from "./postgres-dispatch-admission";
import { dispatchCalendar } from "./postgres-dispatch-calendar";
import { backhaulIncident, dispatchClock, dispatchIncident, dispatchResourceVersion, routeConflict, type StoredRoute } from "./postgres-dispatch-storage";
import { dispatchOrders, localDispatchOrigin } from "./postgres-dispatch-source";
import { dispatchReturnCargo, loadDispatchManifest, verifyDispatchCustody } from "./postgres-dispatch-execution";
import { requestFingerprint } from "./postgres-idempotency";
import { readRentalFulfillmentAdmission } from "./postgres-fulfillment-admission";

export async function assessDispatchRelief(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  route: StoredRoute, input: DispatchReliefAssessment, acceptingAt?: string): Promise<DispatchReliefPreview> {
  if (route.revision !== input.expectedRevision || route.state !== "incident" || route.revision >= 2147483647
    || acceptingAt === undefined && route.command.action === "relief_assign") throw routeConflict();
  const incident = await dispatchIncident(tx, actor, route);
  if (!["driver", "vehicle"].includes(incident.command.kind) || !incident.command.positionReference
    || input.plan.positionReference !== incident.command.positionReference)
    throw new ConflictException("救援交接须引用本次司机或车辆故障的原实际位置依据");
  const original = dispatchRouteResources(route), plan = input.plan;
  if (plan.driverId === original.driverId && plan.capacityId === original.capacityId)
    throw new ConflictException("救援安排须明确接管的人员或替代运力");
  const driver = await dispatchResourceVersion(tx, actor, { kind: "driver", id: plan.driverId });
  const capacity = await dispatchResourceVersion(tx, actor, { kind: "capacity", id: plan.capacityId });
  if (driver?.resource.kind !== "driver" || capacity?.resource.kind !== "capacity"
    || driver.revision !== plan.driverRevision || capacity.revision !== plan.capacityRevision) throw routeConflict();
  if (dispatchBackhaul(route) && plan.mode !== "return") throw new ConflictException("原退回途中救援须继续回原仓核验");
  const manifest = loadDispatchManifest(route);
  const cargo = dispatchReturnCargo(route, manifest, dispatchBackhaul(route) ? await backhaulIncident(tx, actor, route) : incident.command);
  const orders = await dispatchOrders(tx, actor, route.plan.stops.map(stop => stop.source));
  await verifyDispatchCustody(tx, actor, route, manifest, new Set(cargo.goods.map(item => item.allocationId)), orders);
  const next = route.stop - 1;
  const expected = plan.mode === "return" ? [] : route.plan.stops.slice(next);
  if (plan.stops.length !== expected.length || plan.stops.some((stop, index) => stop.stop !== next + index + 1
    || stop.handlingMinutes < expected[index].handlingMinutes))
    throw new ConflictException("救援须沿原剩余站序和装卸要求安排，改约或改货须先完成实物退回，再回原订单办理");
  const carried: TransportLoad = { pieces: 0, grams: 0, cubicCentimeters: 0 };
  const qualifications = new Set<string>(), handling = new Set<string>();
  for (const [index, stop] of route.plan.stops.entries()) {
    const visited = index < next;
    if (stop.source.direction === "collection" ? !visited : visited) continue;
    for (const code of stop.requiredQualifications) qualifications.add(code);
    for (const code of stop.requiredHandling) handling.add(code);
    if (stop.source.direction === "collection" || plan.mode === "return") {
      for (const key of ["pieces", "grams", "cubicCentimeters"] as const) carried[key] += stop.load[key];
    }
  }
  const startsAt = acceptingAt ?? plan.startsAt;
  const remaining: DispatchPlan = { ...route.plan, ...plan, startsAt, loadingMinutes: plan.handlingMinutes,
    stops: expected.map((stop, index) => ({ ...stop, ...plan.stops[index] })) };
  const { visits, ...journey } = dispatchLoad(remaining, driver.resource, capacity.resource,
    { load: carried, qualifications: [...qualifications], handling: [...handling] });
  // 接管在原故障位置。经营日历覆盖后续客户交接和原仓卸货，不将路边交接伪作门店装车。
  const category = await services.foundation.categories.forWorkspace(actor.tenantId, actor.workspaceId, tx);
  if (![driver.resource, capacity.resource].every(resource => resource.categories.some(code => matchesRentalCategoryCode(code, category.definition.code))))
    throw new ConflictException("救援人员或运力未核定原货类");
  const calendar = await dispatchCalendar(tx, actor, category.definition.code, visits.slice(1));
  const receipts: string[] = [], sites = new Set([route.plan.locationId]), capacities = new Map<string, number>();
  const bases: { orderId: string; sourceHash: string }[] = [];
  const capabilities = new Set<"delivery" | "return">();
  for (const [index, stop] of remaining.stops.entries()) {
    const order = orders.get(stop.source.orderId)!;
    const source = localDispatchOrigin(actor, order, stop.source);
    const frozen = manifest[next + index];
    if (source.origin.gaps.length || !source.appointmentHash || source.appointmentHash !== frozen.appointmentHash
      || source.place !== route.plan.locationId || !source.destination || !calendar.fulfillment.enabledModes.includes(order.fulfillmentMode))
      throw new ConflictException("救援后续站点的原预约、服务或交接依据已变化，请回原单核对");
    requireDispatchGoods(stop.goods, source.origin.items, stop.source.direction === "outbound");
    const actual = new Map(source.origin.items.map(item => [item.allocationId, item]));
    if (frozen.items.some(item => {
      const row = actual.get(item.allocationId);
      return !row || row.orderLineId !== item.orderLineId || row.itemGroupId !== item.itemGroupId
        || row.assetId !== item.assetId || row.quantity !== item.sourceQuantity;
    })) throw new ConflictException("救援原清单的实物或可交回份额已变化");
    const visit = visits[index + 1];
    if (!source.origin.windowStart || !source.origin.windowEnd || visit.from < Date.parse(source.origin.windowStart)
      || (stop.source.occurrenceId ? visit.to > Date.parse(source.origin.windowEnd) : visit.from !== Date.parse(source.origin.windowEnd)))
      throw new ConflictException("救援后无法满足原预约，须先按原路线退回核验，再从原订单配送更正入口重核服务预约");
    const point = source.destination.kind === "tenant_location" ? source.destination.locationId : undefined;
    const driverAreas = driver.resource.areas.filter(area => area.locationId === point);
    const capacityAreas = capacity.resource.areas.filter(area => area.locationId === point);
    const region = source.destination.kind === "customer_address" ? source.destination.region : driverAreas[0];
    if (!region || !evaluateDeliveryServiceArea(calendar.fulfillment.deliveryServiceArea, region).allowed
      || !evaluateDeliveryServiceArea({ mode: "allowlist", areas: driverAreas }, region).allowed
      || !evaluateDeliveryServiceArea({ mode: "allowlist", areas: capacityAreas }, region).allowed)
      throw new ConflictException("救援后续站点超出原门店、接管人员或运力区域");
    source.origin.locationIds.forEach(id => sites.add(id));
    capabilities.add(stop.source.direction === "outbound" ? "delivery" : "return");
    bases.push({ orderId: order.id, sourceHash: source.origin.sourceHash });
    if (source.reservation) {
      const total = (capacities.get(source.reservation.capacity.id) ?? 0) + source.reservation.quantity;
      if (total > source.reservation.capacity.usedQuantity) throw new ConflictException("救援的原配送发生项超过已确认容量");
      capacities.set(source.reservation.capacity.id, total);
      receipts.push(source.reservation.id);
    }
  }
  for (const order of orders.values()) {
    sites.add(order.fulfillmentLocationId);
    if (order.returnLocationId) sites.add(order.returnLocationId);
  }
  if (plan.mode === "return" || carried.pieces) capabilities.add("return");
  await checkDriver(tx, actor, services, plan.driverId, sites, [...orders.keys()], true);
  await readRentalFulfillmentAdmission(tx, actor.tenantId, actor.workspaceId,
    [...capabilities].map(capability => ({ locationId: route.plan.locationId, capability })));
  await holdDispatchSources(tx, actor, [...orders.keys()], receipts);
  await checkDispatchOccupancy(tx, actor, remaining, journey.endsAt, acceptingAt !== undefined);
  if (acceptingAt === undefined && Date.parse(startsAt) < Date.parse(await dispatchClock(tx)))
    throw new ConflictException("救援接管的计划时点已过，请重新安排");
  const basisHash = requestFingerprint({ tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    planRevision: route.planRevision, stop: route.stop, incident, original, driver, capacity, manifest,
    categoryVersionId: category.categoryVersionId, adoptionRevision: category.adoptionRevision, calendar, bases });
  return { ...journey, timeZone: calendar.timeZone, basisHash, sourceRevision: route.revision, incidentRevision: incident.revision,
    legs: journey.legs.map((leg, index) => ({ ...leg, fromStop: index === 0 ? 0 : next + index })),
    fromDriverId: original.driverId, fromCapacityId: original.capacityId,
    goods: cargo.goods.map(({ allocationId, quantity }) => ({ allocationId, quantity })),
    planHash: requestFingerprint({ routeId: route.routeId, revision: route.revision, plan, basisHash, journey, goods: cargo.goods }) };
}

export async function prepareDispatchRelief(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  current: StoredRoute, command: DispatchReliefCommand): Promise<StoredRoute> {
  if (current.revision !== command.expectedRevision || current.state !== "incident" || current.revision >= 2147483647) throw routeConflict();
  const recordedAt = await dispatchClock(tx);
  if (Date.parse(command.occurredAt) < Date.parse(current.occurredAt) || Date.parse(command.occurredAt) > Date.parse(recordedAt))
    throw new ConflictException("救援办理时点须在原事件与本次登记之间");
  const next: StoredRoute = { ...current, revision: current.revision + 1, recordedBy: actor.userId, recordedAt,
    occurredAt: command.occurredAt, command, operationId: command.operationId, originReceipts: [] };
  if (command.action === "relief_assign") {
    const preview = await assessDispatchRelief(tx, actor, services, current, command);
    if (preview.planHash !== command.planHash) throw new ConflictException("救援试排和当前原件不符，请重新核对");
    next.incidentRevision = preview.incidentRevision;
    next.reliefPreview = preview;
    return next;
  }
  if (current.command.action !== "relief_assign" || current.command.operationId !== command.offerOperationId || !current.reliefPreview)
    throw new ConflictException("救援安排已变更，请核对原安排号和修订");
  if (command.action === "relief_cancel" || command.action === "relief_decline") {
    if (command.action === "relief_decline" && actor.userId !== current.command.plan.driverId)
      throw new ForbiddenException("仅本次救援接收人可以拒绝原安排");
    delete next.reliefPreview;
    return next;
  }
  const offer = current.command;
  if (actor.userId !== offer.plan.driverId || command.positionReference !== offer.plan.positionReference)
    throw new ForbiddenException("仅本次救援接收人可以在原故障位置确认接管");
  if (Date.parse(command.occurredAt) < Date.parse(offer.plan.startsAt))
    throw new ConflictException("救援接管尚未到原安排时点");
  const preview = await assessDispatchRelief(tx, actor, services, current,
    { routeId: current.routeId, expectedRevision: current.revision, plan: offer.plan }, command.occurredAt);
  if (preview.basisHash !== current.reliefPreview.basisHash) throw new ConflictException("救援安排后的原依据已变化，须重新确认");
  requireDispatchGoods(command.goods, preview.goods, true);
  next.execution = { plan: offer.plan, preview, offerOperationId: offer.operationId, offerRevision: current.revision,
    fromDriverId: preview.fromDriverId, fromCapacityId: preview.fromCapacityId, acceptedAt: command.occurredAt, reference: command.reference };
  next.state = offer.plan.mode === "return" || current.stop > current.plan.stops.length ? "returning" : "en_route";
  if (offer.plan.mode === "return") next.returnIncidentRevision = current.returnIncidentRevision ?? preview.incidentRevision;
  if (offer.plan.mode === "continue") delete next.incidentRevision;
  delete next.reliefPreview;
  return next;
}
