/** 运输费用只认已执行原事件。装载和收回按原分配取量，承运包裹缺内容时不推算资产。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import { readDispatchCarrierOrigin, readDispatchOrigin, verifyDispatchOriginAccess, type DispatchCarrierReader } from "./postgres-dispatch-source";
import { dispatchCostExecutions, readDispatchRoute } from "./postgres-dispatch-storage";
import { loadDispatchManifest } from "./postgres-dispatch-execution";
import { requireDispatchGoods } from "./transport-dispatch-load";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchCostBasis, type DispatchCostBasis, type DispatchCostTask } from "./transport-dispatch-costs";
import { readDispatchCarrierCostContents } from "./postgres-dispatch-carrier-cost-contents";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { DispatchOrigin } from "./transport-dispatch";

type RouteCostReader = Pick<RentalCoreFactTransaction, "$queryRaw" | "rentalOrder">;
type RouteTask = Extract<DispatchCostTask, { kind: "route" }>;

export async function readDispatchRouteCostBasis(tx: RouteCostReader, actor: DispatchActor, task: RouteTask) {
  const [basis] = await readDispatchRouteCostBases(tx, actor, [task]);
  return basis;
}

export async function readDispatchRouteCostBases(tx: RouteCostReader, actor: DispatchActor, tasks: readonly RouteTask[]) {
  const executions = await dispatchCostExecutions(tx, actor, tasks);
  return executions.map((execution, index) => routeCostBasis(actor, tasks[index], execution));
}

function routeCostBasis(actor: DispatchActor, task: RouteTask,
  { route, departed, handovers, losses }: Awaited<ReturnType<typeof dispatchCostExecutions>>[number]): DispatchCostBasis {
  const goods: DispatchCostBasis["goods"] = [];
  if (departed.command.action !== "depart" || departed.planRevision !== route.planRevision)
    throw new ConflictException("原出发依据不完整");
  const manifest = loadDispatchManifest(route);
  const byStop = new Map(handovers.map(row => [row.stop, row]));
  const positions = new Map<string, number>();
  const outbound = manifest.flatMap((entry, index) => route.plan.stops[index].source.direction === "outbound" ? entry.items : []);
  requireDispatchGoods(departed.command.loaded, outbound, true);
  for (const [index, entry] of manifest.entries()) {
    const stop = route.plan.stops[index], actual = byStop.get(index + 1);
    for (const item of entry.items) {
      if (positions.has(item.allocationId)) throw new ConflictException("原运输分配重复，无法核对实际数量");
      positions.set(item.allocationId, index);
    }
    if (stop.source.direction === "collection") {
      if (!actual) continue;
      requireDispatchGoods(actual.goods, entry.items, true);
    }
    for (const item of entry.items) goods.push({ key: JSON.stringify([entry.orderId, item.allocationId]),
      orderId: entry.orderId, orderLineId: item.orderLineId, allocationId: item.allocationId, itemGroupId: item.itemGroupId,
      locationId: route.plan.locationId, assetId: item.assetId, quantity: item.quantity,
      loadedAt: stop.source.direction === "outbound" ? departed.occurredAt : actual!.occurredAt,
      unloadedAt: stop.source.direction === "outbound" ? actual?.occurredAt ?? route.occurredAt : route.occurredAt });
  }
  if (new Set(goods.map(row => row.key)).size !== goods.length
    || Date.parse(departed.occurredAt) > Date.parse(route.occurredAt)) throw new ConflictException("原运输分配或执行次序有冲突");
  const carried = new Map(goods.map(item => [item.allocationId!, item]));
  if (carried.size !== goods.length) throw new ConflictException("原运输分配重复，无法核对异常后的数量");
  const lost: DispatchCostBasis["goods"] = [];
  let priorLoss = Date.parse(departed.occurredAt);
  for (const loss of losses) {
    const at = Date.parse(loss.command.occurredAt);
    if (at < priorLoss || at > Date.parse(route.occurredAt)) throw new ConflictException("原物品异常时序无法核对");
    priorLoss = at;
    for (const affected of loss.command.affected!) {
      const index = positions.get(affected.allocationId);
      if (index === undefined) throw new ConflictException("异常物品没有对应的原运输分配");
      const send = route.plan.stops[index].source.direction === "outbound";
      // 客户尚未交回的缺件只留原异常，不能充作本趟曾运输的物品。
      if (!send && index + 1 >= loss.stop) continue;
      const item = carried.get(affected.allocationId);
      if (!item || send && index + 1 < loss.stop || at < Date.parse(item.loadedAt)
        || at > Date.parse(item.unloadedAt) || affected.quantity > item.quantity)
        throw new ConflictException("原装载、缺失数量或实际交接顺序不一致");
      lost.push({ ...item, key: JSON.stringify([item.key, "loss", loss.revision]), quantity: affected.quantity,
        unloadedAt: loss.command.occurredAt });
      if (affected.quantity === item.quantity) carried.delete(affected.allocationId);
      else carried.set(affected.allocationId, { ...item, quantity: item.quantity - affected.quantity });
    }
  }
  const actualGoods = lost.length ? [...carried.values(), ...lost] : goods;
  // 原排程已核每站取还库等于本趟地点，批读执行依据时已核每张原单的两端读权。
  const locationIds = [route.plan.locationId];
  locationIds.forEach(actor.site);
  const basis = { task, locationId: route.plan.locationId, locationIds, startedAt: departed.occurredAt, throughAt: route.occurredAt,
    goods: actualGoods, gaps: [] };
  return dispatchCostBasis.parse({ ...basis, hash: requestFingerprint({ basis, departed, route, handovers }) });
}

export function dispatchCostOriginBasis(task: Exclude<DispatchCostTask, { kind: "route" }>, origin: DispatchOrigin): DispatchCostBasis {
  const goods: DispatchCostBasis["goods"] = [];
  const index = origin.events.findIndex(row => row.id === task.eventId && row.verified);
  if (index < 0) throw new ConflictException("原承运或调拨事件尚无可信执行依据");
  const events = origin.events.slice(0, index + 1);
  if (events.some(row => !row.verified)) throw new ConflictException("运输前序原件尚待核对");
  const selected = events.at(-1)!;
  const parcel = origin.carrier?.parcels.find(row => row.eventIds.includes(task.eventId));
  const relevant = parcel ? events.filter(row => parcel.eventIds.includes(row.id)) : events;
  if (task.kind === "carrier" && (!parcel || !["outbound_dispatched", "customer_signed", "customer_handoff", "warehouse_received"].includes(selected.type)))
    throw new ConflictException("承运费用缺少对应方向的原运单和实际发生事件");
  if (origin.transfer) goods.push({ key: origin.transfer.assetId, orderId: null, orderLineId: null, allocationId: null,
    itemGroupId: origin.transfer.itemGroupId, locationId: origin.transfer.fromLocationId, assetId: origin.transfer.assetId, quantity: 1,
    loadedAt: relevant[0].occurredAt, unloadedAt: selected.occurredAt });
  const locationId = origin.transfer?.fromLocationId
    ?? (parcel?.direction === "collection" ? origin.locationIds.at(-1)! : origin.locationIds[0]);
  const basis = { task, locationId, locationIds: [...origin.locationIds].sort(), startedAt: relevant[0].occurredAt,
    throughAt: selected.occurredAt, goods, gaps: task.kind === "carrier" ? ["parcel_contents_unverified"] : [] };
  return dispatchCostBasis.parse({ ...basis, hash: requestFingerprint({ basis, events: relevant,
    parcel: parcel && { ...parcel, eventIds: relevant.map(row => row.id) } }) });
}

export async function readDispatchCarrierCostBasis(tx: DispatchCarrierReader, actor: DispatchActor,
  task: Extract<DispatchCostTask, { kind: "carrier" }>, recordedHash?: string): Promise<DispatchCostBasis> {
  const { origin, events } = await readDispatchCarrierOrigin(tx, actor, { kind: "carrier", orderId: task.orderId });
  const parcel = origin.carrier?.parcels.find(row => row.eventIds.includes(task.eventId));
  const start = events.find(event => parcel?.eventIds.includes(event.id)
    && (event.type === "outbound_dispatched" || event.type === "customer_handoff"));
  if (!parcel || !start) throw new ConflictException("承运费用缺少本方向的原发运或交寄里程碑");
  const read = async (sequence: DispatchOrigin) => {
    const basis = dispatchCostOriginBasis(task, sequence);
    // 存量未分配成本保留原摘要，不能回填历史来源。
    return task.contentsVersion ? readDispatchCarrierCostContents(tx, actor, basis, start) : basis;
  };
  // 同刻发运与签收可能分别取应用时钟和事务起点登记。只校正本方向已核实的两端，
  // 避免后到的签收改变起点费用，或签收费用的原件漏掉发运。原运单顺序和摘要独立保留。
  const pair = origin.events.filter(row => parcel.eventIds.includes(row.id));
  if (pair.length !== 2 || pair[1].id !== start.id || pair[0].occurredAt !== pair[1].occurredAt
    || !pair.every(row => row.verified)) return read(origin);
  const [arrival, departure] = pair;
  const ordered = [...origin.events];
  ordered[origin.events.indexOf(departure)] = arrival;
  ordered[origin.events.indexOf(arrival)] = departure;
  const basis = await read({ ...origin, events: ordered });
  // 只为已保存的成本重建旧顺序。调用者还须逐字段复核整份依据，首次办理不能指定旧算法。
  if (recordedHash && recordedHash !== basis.hash) {
    const previous = await read(origin);
    if (previous.hash === recordedHash) return previous;
  }
  return basis;
}

export async function readDispatchCostBasis(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  task: DispatchCostTask, recordedHash?: string): Promise<DispatchCostBasis> {
  if (task.kind === "route") return readDispatchRouteCostBasis(tx, actor, task);
  if (task.kind === "carrier") return readDispatchCarrierCostBasis(tx, actor, task, recordedHash);
  const source = { kind: "transfer" as const, assetId: task.assetId, transferId: task.transferId };
  return dispatchCostOriginBasis(task, await readDispatchOrigin(tx, actor, services, source));
}

/** 已保存的拒绝结果只复核原任务当前读权，不再次要求当时尚不存在的出发、可信事件或装载依据。
 * 新办理与成功收据仍沿完整执行依据核验，不能借拒绝回读取得其他任务内容。 */
export async function verifyDispatchCostTaskAccess(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  task: DispatchCostTask): Promise<void> {
  if (task.kind === "route") {
    if (!await readDispatchRoute(tx, actor, task.routeId, task.revision))
      throw new NotFoundException("当前范围未找到运输执行原件");
    return;
  }
  const source = task.kind === "carrier" ? { kind: "carrier" as const, orderId: task.orderId }
    : { kind: "transfer" as const, assetId: task.assetId, transferId: task.transferId };
  await verifyDispatchOriginAccess(tx, actor, services, source);
}
