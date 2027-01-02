/** 自营路线按获派人和当前修订逐站登记。租赁交付、计租及库存始终取原订单和仓库结果。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { assessDispatch, holdDispatchSources } from "./postgres-dispatch-admission";
import { collectionSignature, verifyDispatchHandover, type HandoverCheck } from "./postgres-dispatch-handover";
import { prepareUndeliveredStock } from "./postgres-dispatch-inventory";
import { collectionBasis, dispatchMetadata, dispatchOrders, localDispatchOrigin, type DispatchOrder } from "./postgres-dispatch-source";
import { backhaulIncident, dispatchClock, dispatchHandovers, dispatchIncident, routeConflict, type StoredRoute } from "./postgres-dispatch-storage";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import { requireDispatchGoods } from "./transport-dispatch-load";
import { dispatchBackhaul, dispatchRouteResources } from "./transport-dispatch-relief";
import type { DispatchExecution, DispatchIncident, DispatchIntake, DispatchItem, DispatchPreview } from "./transport-dispatch";

type Manifest = NonNullable<DispatchPreview["manifest"]>;

export function loadDispatchManifest(route: StoredRoute) {
  const manifest = route.preview.manifest;
  if (!manifest || manifest.length !== route.plan.stops.length) throw new ConflictException("须按原单重新核定装载及回收清单");
  for (const [index, entry] of manifest.entries()) {
    const stop = route.plan.stops[index];
    if (entry.orderId !== stop.source.orderId || entry.items.some(item => !(item.sourceQuantity >= item.quantity))) throw routeConflict();
    requireDispatchGoods(stop.goods, entry.items, true);
  }
  return manifest;
}

async function depart(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, current: StoredRoute,
  command: Extract<DispatchExecution, { action: "depart" }>, manifest: Manifest) {
  const { plan, state, preview } = current;
  if (state !== "accepted" || current.stop !== 1) throw routeConflict();
  const outbound = manifest.flatMap((entry, index) => plan.stops[index].source.direction === "outbound" ? entry.items : []);
  requireDispatchGoods(command.loaded, outbound, true);
  const checked = await assessDispatch(tx, actor, services, { plan, expectedRevision: current.revision },
    { route: current, departureAt: command.occurredAt });
  if (checked.preview.planHash !== preview.planHash || !isDeepStrictEqual(checked.preview.manifest, manifest))
    throw new ConflictException("派单后原单、物品或人车依据已变化，须重新核定");
}

async function receiveCollection(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, route: StoredRoute,
  command: Extract<DispatchExecution, { action: "handover" }>, entry: Manifest[number]) {
  const { source, sourceHash, goods } = route.plan.stops[command.stop - 1];
  const orders = await dispatchOrders(tx, actor, [source]);
  const order = orders.get(source.orderId)!;
  const { origin, reservation, appointmentHash } = localDispatchOrigin(actor, order, source, Date.parse(command.occurredAt));
  if (origin.gaps.length || !appointmentHash || entry.appointmentHash !== appointmentHash
    || (entry.collectionHash ? collectionBasis(order, goods, appointmentHash, reservation) !== entry.collectionHash
      : origin.sourceHash !== sourceHash)) throw new ConflictException("原回收约定、可交回份额或实物已变化，请核对原单");
  requireDispatchGoods(goods, origin.items, false);
  await holdDispatchSources(tx, actor, [source.orderId], reservation ? [reservation.id] : []);
  return collectionSignature(tx, actor, services, order, command.operationId, command.reference);
}

/** 已交付的送出件与尚未接收的客户物品都不在车上。中止后仍沿下一未办站点切分原清单。 */
export function dispatchReturnCargo(route: StoredRoute, manifest: Manifest, incident: DispatchIncident) {
  const loaded: DispatchItem[] = [], collected: DispatchItem[] = [];
  for (const [index, entry] of manifest.entries()) {
    const visited = index + 1 < route.stop;
    const send = route.plan.stops[index].source.direction === "outbound";
    if (send && !visited) loaded.push(...entry.items);
    if (!send && visited) collected.push(...entry.items);
  }
  if (incident.affected) {
    const eligible = [...loaded, ...collected];
    // 到场时可以记录客户尚未交回的异常，未签收的物品不能进入退车实收清单。
    if (route.plan.stops[route.stop - 1]?.source.direction === "collection" && route.state !== "en_route")
      eligible.push(...manifest[route.stop - 1].items);
    requireDispatchGoods(incident.affected, eligible, false);
  }
  const affected = new Map<string, number>();
  if (["missing", "damage", "lost"].includes(incident.kind)) {
    if (!incident.affected?.length) throw new ConflictException("请逐项指明异常物品的原分配及涉及数量");
    for (const item of incident.affected) affected.set(item.allocationId, item.quantity);
  }
  const undelivered = loaded.flatMap(item => {
    const quantity = affected.get(item.allocationId);
    return quantity ? [{ ...item, quantity }] : [];
  });
  // 缺失份额仍须有原处置，不能要求司机和仓库都将丢失物品填成已实收。
  const absent = incident.kind === "missing" || incident.kind === "lost";
  const goods = [...loaded, ...collected].flatMap(item => {
    const quantity = item.quantity - (absent ? affected.get(item.allocationId) ?? 0 : 0);
    return quantity ? [{ ...item, quantity }] : [];
  });
  return { affected, goods, undelivered };
}

export async function verifyDispatchCustody(tx: DispatchTx, actor: DispatchActor, route: StoredRoute, manifest: Manifest,
  affected: ReadonlySet<string> = new Set(), observedOrders?: ReadonlyMap<string, DispatchOrder>) {
  const stops = route.plan.stops.map((stop, index) => ({ ...stop, index }))
    .filter(stop => stop.source.direction === "outbound" ? stop.index + 1 >= route.stop
      : manifest[stop.index].items.some(row => affected.has(row.allocationId)));
  if (!stops.length) return;
  const ids = stops.map(stop => stop.source.orderId);
  const orders = observedOrders ?? await dispatchOrders(tx, actor, stops.map(stop => stop.source));
  await holdDispatchSources(tx, actor, ids, []);
  for (const { source, index } of stops) {
    const order = orders.get(source.orderId)!;
    if (source.direction === "collection") {
      // 订单可能已按原键实收、运输回执尚未补登。该批异常须回到原检查，不能在仓库实收后再将它转回在途。
      const active = new Map(order.allocations.map(row => [row.id, row]));
      for (const item of manifest[index].items) {
        if (!affected.has(item.allocationId)) continue;
        const row = active.get(item.allocationId);
        if (!row || row.status !== "picked_up" && !(row.status === "locked" && dispatchMetadata.safeParse(row.metadata).data?.exchangeId)
          || row.quantity !== item.sourceQuantity
          || row.assetId !== item.assetId || row.orderLineId !== item.orderLineId || (row.itemGroupId ?? row.asset?.itemGroupId) !== item.itemGroupId)
          throw new ConflictException("本批回收实物已办理或余量已变，请先核对仓库原检查和实收凭据");
      }
      continue;
    }
    if (order.status !== "READY_FOR_PICKUP" || order.fulfillmentLocationId !== route.plan.locationId)
      throw new ConflictException("原交付已办理或地点已变，请先按原交接号核实");
    const assigned = new Map(order.allocations.filter(row => row.status === "locked" || row.status === "allocated")
      .map(row => [row.id, row]));
    if (assigned.size !== manifest[index].items.length) throw routeConflict();
    for (const item of manifest[index].items) {
      const row = assigned.get(item.allocationId);
      if (!row || row.quantity !== item.quantity || row.assetId !== item.assetId || row.orderLineId !== item.orderLineId
        || (row.itemGroupId ?? row.asset?.itemGroupId) !== item.itemGroupId)
        throw new ConflictException("未交付实物与原装载分配不一致");
    }
  }
}

async function reportIncident(tx: DispatchTx, actor: DispatchActor, route: StoredRoute, manifest: Manifest, command: DispatchIncident) {
  if (!["en_route", "in_review", "returning"].includes(route.state)) throw routeConflict();
  if (dispatchBackhaul(route) && !["driver", "vehicle"].includes(command.kind))
    throw new ConflictException("原退回途中新增实物异常须沿原异常和原处置核对");
  if (["refused", "absent"].includes(command.kind) && (route.state !== "in_review" || route.command.action !== "arrive"
    || !command.contactAttempt)) throw new ConflictException("拒收或客户不在须有本站到场记录和联系尝试");
  if (["vehicle", "driver"].includes(command.kind) && !command.positionReference)
    throw new ConflictException("人员或车辆故障须登记实际位置来源");
  const cargo = dispatchReturnCargo(route, manifest, dispatchBackhaul(route) ? await backhaulIncident(tx, actor, route) : command);
  if (dispatchBackhaul(route) && command.affected) requireDispatchGoods(command.affected, cargo.goods, false);
  // 原订单交付成功而运输端未收到响应时，不能把这批货再认作拒收退回。
  const affected = new Set([...cargo.goods, ...(command.affected ?? [])].map(row => row.allocationId));
  await verifyDispatchCustody(tx, actor, route, manifest, affected);
}

async function warehouse(tx: DispatchTx, actor: DispatchActor, services: DispatchServices, route: StoredRoute, manifest: Manifest,
  command: Extract<DispatchExecution, { action: "warehouse" }> | DispatchIntake) {
  if (route.state !== "returning") throw routeConflict();
  let affected: ReadonlyMap<string, number> | undefined;
  let applyStock: (() => Promise<void>) | undefined;
  let returnIncidentRevision: number | undefined;
  if (command.action === "receive_return") {
    if (!dispatchBackhaul(route)) throw routeConflict();
    const incident = await backhaulIncident(tx, actor, route);
    returnIncidentRevision = incident.expectedRevision + 1;
    const cargo = dispatchReturnCargo(route, manifest, incident);
    affected = cargo.affected;
    const returningGoods = route.command.action === "backhaul" ? route.command.goods : route.execution?.preview.goods;
    if (!returningGoods) throw routeConflict();
    requireDispatchGoods(returningGoods, cargo.goods, true);
    requireDispatchGoods(command.goods, cargo.goods, true);
    await verifyDispatchCustody(tx, actor, route, manifest);
    applyStock = await prepareUndeliveredStock(tx, actor, services, route, incident, cargo.undelivered, command);
  } else if (dispatchBackhaul(route) || route.stop !== manifest.length + 1) throw routeConflict();
  const handovers = await dispatchHandovers(tx, actor, route);
  const receipts = await verifyDispatchHandover(tx, actor, "return", route.plan.locationId,
    dispatchWarehouseChecks(route, manifest, command, handovers, affected));
  return { receipts, applyStock, returnIncidentRevision };
}

/** 写入和费用回读共用逐站原键及同一实收窗口，部分归还不能借另一趟或另一批的收据归集。 */
export function dispatchWarehouseChecks(route: StoredRoute, manifest: Manifest,
  command: Extract<DispatchExecution, { action: "warehouse" }> | DispatchIntake,
  handovers: Awaited<ReturnType<typeof dispatchHandovers>>, affected?: ReadonlyMap<string, number>) {
  if (handovers.length !== route.stop - 1) throw new ConflictException("原站点交接不完整");
  const collections = handovers.filter(row => route.plan.stops[row.stop - 1].source.direction === "collection");
  // 单站可直接提供原归还操作号。多站须逐单给出原键，绝不按数组位置猜测归属。
  const refs = command.returns ?? (collections.length === 1 ? [{ stop: collections[0].stop, reference: command.reference }] : []);
  const byStop = new Map(refs.map(row => [row.stop, row.reference]));
  if (refs.length !== collections.length || byStop.size !== collections.length)
    throw new ConflictException("请按回收站点逐单核对原仓库接收操作号");
  return collections.map((received): HandoverCheck => {
    const entry = manifest[received.stop - 1], reference = byStop.get(received.stop);
    if (!reference) throw new ConflictException("缺少本次回收对应的原归还操作号");
    requireDispatchGoods(received.goods, entry.items, true);
    return { source: route.plan.stops[received.stop - 1].source, appointmentHash: entry.appointmentHash, items: entry.items, reference, affected,
      from: Date.parse(handovers[handovers.length - 1].occurredAt), to: Date.parse(command.occurredAt) };
  });
}

export async function prepareDispatchExecution(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  current: StoredRoute, command: DispatchExecution | DispatchIntake): Promise<{ route: StoredRoute; applyStock?: () => Promise<void> }> {
  if (command.action === "receive_return") {
    if (dispatchRouteResources(current).driverId === actor.userId || !actor.allowed("rental-os:order:return") && !actor.allowed("rental-os:order:operate"))
      throw new ForbiddenException("中止运输须由有原归还权限的其他收货人独立清点接收");
  } else if (dispatchRouteResources(current).driverId !== actor.userId) throw new ForbiddenException("仅当前获派人员可以登记运输交接");
  const { expectedRevision, occurredAt, operationId } = command;
  if (current.revision !== expectedRevision || expectedRevision >= 2147483647) throw routeConflict();
  const recordedAt = await dispatchClock(tx);
  if (Date.parse(occurredAt) < Date.parse(current.occurredAt) || Date.parse(occurredAt) > Date.parse(recordedAt))
    throw new ConflictException("实际发生时点须在上次事件与当前登记时点之间");
  const manifest = loadDispatchManifest(current);
  const next: StoredRoute = { ...current, revision: expectedRevision + 1, recordedBy: actor.userId,
    command, operationId, recordedAt, occurredAt, originReceipts: [] };
  let applyStock: (() => Promise<void>) | undefined;
  switch (command.action) {
    case "depart":
      await depart(tx, actor, services, current, command, manifest);
      next.state = "en_route";
      break;
    case "arrive":
      if (current.state !== "en_route" || command.stop !== current.stop || command.stop > manifest.length) throw routeConflict();
      next.state = "in_review";
      break;
    case "handover": {
      if (current.state !== "in_review" || command.stop !== current.stop || current.command.action !== "arrive") throw routeConflict();
      const entry = manifest[command.stop - 1], stop = current.plan.stops[command.stop - 1];
      requireDispatchGoods(command.goods, entry.items, true);
      if (stop.source.direction === "outbound") {
        next.originReceipts = await verifyDispatchHandover(tx, actor, "pickup", current.plan.locationId, [{
          source: stop.source, appointmentHash: entry.appointmentHash, reference: command.reference, items: entry.items,
          from: Date.parse(current.occurredAt), to: Date.parse(occurredAt) }]);
      } else {
        next.originReceipts = [await receiveCollection(tx, actor, services, current, command, entry)];
      }
      next.stop++;
      next.state = next.stop > manifest.length ? "returning" : "en_route";
      break;
    }
    case "warehouse":
    case "receive_return": {
      const prepared = await warehouse(tx, actor, services, current, manifest, command);
      next.originReceipts = prepared.receipts;
      applyStock = prepared.applyStock;
      // 旧退回安排可能尚未冻结起因修订，本次接收只绑定刚核实的原异常，供库存和费用继续追原件。
      if (prepared.returnIncidentRevision !== undefined) next.returnIncidentRevision = prepared.returnIncidentRevision;
      next.state = command.action === "warehouse" || current.stop > manifest.length ? "completed" : "cancelled";
      break;
    }
    case "incident":
      await reportIncident(tx, actor, current, manifest, command);
      if (dispatchBackhaul(current)) next.returnIncidentRevision = current.returnIncidentRevision
        ?? (await dispatchIncident(tx, actor, current)).revision;
      next.incidentRevision = next.revision;
      next.state = "incident";
      break;
    case "backhaul":
      if (current.state !== "incident" || current.command.action === "relief_assign") throw routeConflict();
      next.returnIncidentRevision = current.returnIncidentRevision ?? (await dispatchIncident(tx, actor, current)).revision;
      requireDispatchGoods(command.goods, dispatchReturnCargo(current, manifest,
        (await dispatchIncident(tx, actor, current, next.returnIncidentRevision)).command).goods, true);
      next.state = "returning";
      break;
  }
  return { route: next, applyStock };
}
