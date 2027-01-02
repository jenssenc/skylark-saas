/** 配送沿原库存锁和原余额复核从装车起的整段占用。原预占已经含套内件和散租行，
 * 同车多单只调整各自原行的起止，不能再把装车数量追加为一笔新需求。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { checkAssignmentWindow } from "./allocation-policy";
import { RentalInventoryMode } from "./contracts";
import { serializedReservationLoad } from "./inventory-capacity";
import { peakReservedQuantity } from "./occupancy";
import { reservationPeriods } from "./postgres-dispatch-occupancy";
import { readReservationAssetIds } from "./postgres-inventory-reservations";
import { readAssetControlReservations, readAssetControls } from "./postgres-asset-control-read";
import { partnerPoolKey, type PartnerWindow } from "./postgres-partner-supply";
import { readSupplyAssignments, readWaitlistAssetHolds, readWaitlistBalances, readWaitlistReservations } from "./postgres-waitlist-matching";
import type { DispatchActor, DispatchServices, DispatchTx } from "./transport-dispatch-access";
import { dispatchMetadata, dispatchOrders, type DispatchOrder } from "./postgres-dispatch-source";
import { dispatchStockSource } from "./postgres-dispatch-stock-disposition";
import { dispatchClock, type StoredRoute } from "./postgres-dispatch-storage";
import { dispatchReservationLookup, requireDispatchGoods } from "./transport-dispatch-load";
import type { DispatchIncident, DispatchIntake, DispatchItem } from "./transport-dispatch";
export { dispatchStockSource } from "./postgres-dispatch-stock-disposition";

/** 新处置逐原分配提交，旧接收继续核原流水。单件仍沿原停租管控，数量件交原库存权威。 */
export async function prepareUndeliveredStock(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  route: StoredRoute, incident: DispatchIncident, items: DispatchItem[], intake: DispatchIntake) {
  const { locationId } = route.plan;
  if (!intake.stockDispositions) {
    await checkUndeliveredStock(tx, actor, locationId, incident, items, intake.occurredAt);
    return;
  }
  const quantityItems = items.filter(item => !item.assetId);
  requireDispatchGoods(intake.stockDispositions, quantityItems, true);
  await checkUndeliveredStock(tx, actor, locationId, incident, items.filter(item => item.assetId), intake.occurredAt);
  const sources = route.plan.stops.filter(stop => stop.source.direction === "outbound").map(stop => stop.source);
  const orders = await dispatchOrders(tx, actor, sources);
  const allocations = new Map<string, { orderId: string; reservationId: string; sourceQuantity: number }>();
  for (const order of orders.values()) {
    const reservationFor = dispatchReservationLookup(order);
    for (const row of order.allocations) {
      if (allocations.has(row.id)) throw new ConflictException("运输异常原分配重复");
      const reservation = reservationFor(row, dispatchMetadata.safeParse(row.metadata).data);
      if (reservation) allocations.set(row.id, { orderId: order.id, reservationId: reservation.id, sourceQuantity: row.quantity });
    }
  }
  const byItem = new Map(quantityItems.map(item => [item.allocationId, item]));
  const parts = intake.stockDispositions.map(part => {
    const item = byItem.get(part.allocationId), original = allocations.get(part.allocationId);
    if (!item || !original) throw new ConflictException("运输异常数量件缺少原订单分配及预占");
    return { ...part, ...original, orderLineId: item.orderLineId, itemGroupId: item.itemGroupId };
  });
  return services.foundation.coreFacts.prepareDispatchStockDispositions({ tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    locationId, incident, intake, parts }, tx);
}

/** 未交付件没有租赁归还检查。退车清点不会自行报损或解除库存，只复核原单件阻租和实际数量减量。 */
export async function checkUndeliveredStock(tx: DispatchTx, actor: DispatchActor, locationId: string,
  incident: DispatchIncident, items: DispatchItem[], receivedAt: string) {
  const { tenantId, workspaceId } = actor;
  const units = new Map<string, string>(), pools = new Map<string, number>();
  for (const item of items) {
    if (item.assetId) units.set(item.assetId, item.itemGroupId);
    else pools.set(item.itemGroupId, (pools.get(item.itemGroupId) ?? 0) + item.quantity);
  }
  if (units.size) {
    const controls = await readAssetControls(tx, tenantId, workspaceId, [...units.keys()], true);
    for (const control of controls) {
      if (control.policy.blocksRental && control.locationId === locationId && units.get(control.assetId) === control.itemGroupId
        && Date.parse(control.startAt) <= Date.parse(receivedAt)) units.delete(control.assetId);
    }
    if (units.size) throw new ConflictException("未交付异常单件尚无已生效的原实物停租管控，请先核对原件");
  }
  if (!pools.size) return;
  const entries = await tx.rentalStockLedgerEntry.findMany({ where: { tenantId, workspaceId, locationId,
    sourceDocumentNo: dispatchStockSource(incident), itemGroupId: { in: [...pools.keys()] } },
    select: { itemGroupId: true, operationType: true, entryKind: true, quantityDelta: true,
      onHandBefore: true, onHandAfter: true, maintenanceDelta: true, createdAt: true }, take: factLimit + 1 });
  if (entries.length > factLimit) throw new ServiceUnavailableException("本次异常的原库存流水超出完整核对范围");
  for (const row of entries) {
    if (row.entryKind !== "single" || !["scrap", "count_adjustment"].includes(row.operationType)
      || row.quantityDelta >= 0 || row.maintenanceDelta !== 0 || row.onHandAfter < 0
      || row.onHandAfter - row.onHandBefore !== row.quantityDelta
      || row.createdAt.getTime() < Date.parse(incident.occurredAt) || row.createdAt.getTime() > Date.parse(receivedAt))
      throw new ConflictException("本次运输异常的库存来源或数量前后像不符，请核对原流水");
    pools.set(row.itemGroupId, pools.get(row.itemGroupId)! + row.quantityDelta);
  }
  if ([...pools.values()].some(quantity => quantity !== 0))
    throw new ConflictException("未交付异常数量缺少与本次异常单据、地点和型号逐池相符的原库存处置，仍保留原占用");
}

export interface DispatchCargo {
  order: DispatchOrder;
  items: DispatchItem[];
  period: { startAt: string; endAt: string };
}

const factLimit = 10000;
// 其他客户的原机号只用于核连续占用。不能用本车的合作授权缩减其他客户的预占。
type Occupancy = DispatchCargo["period"] & { quantity: number; assetIds?: string[]; otherOrder?: boolean };
type Pool = { inventoryMode: RentalInventoryMode; orders: Map<string, number>; units: Set<string>; periods: Occupancy[] };
type SupplyLimit = { blockedAssets: ReadonlySet<string>; withheld: ReadonlyMap<string, number> };

/** 单件还须能从上一单归还地点接到本次装车，并从本次归还地点接到下一单。机号不另扣同池数量。 */
async function checkOtherLoads(tx: DispatchTx, actor: DispatchActor, loading: Map<string, DispatchCargo>,
  cargo: Map<string, DispatchCargo>, reservations: Awaited<ReturnType<typeof readWaitlistReservations>>, now: Date) {
  const { tenantId, workspaceId } = actor;
  const { occupancy, loads, collections, byReservation } = await readSupplyAssignments(tx, tenantId, workspaceId,
    [...loading.keys()], reservations, now, factLimit, new Set(cargo.keys()));
  for (const [id, { order, period }] of loading) {
    const rows = occupancy.get(id);
    if (!rows?.some(row => row.orderId === order.id && row.locationId === order.fulfillmentLocationId))
      throw new ServiceUnavailableException("装车单件缺少对应的原预占");
    if (rows.some(row => row.orderId !== order.id && (row.status === "picked_up" || loads.get(row.orderId)?.departed)))
      throw new ConflictException("装车单件已在途或仍缺原归还依据");
    const result = checkAssignmentWindow(order, { id, locationId: order.fulfillmentLocationId }, rows, period);
    if (typeof result === "string") throw new ConflictException(result);
  }
  return { loads, collections, byReservation };
}

/** 同型号中尚未落实机号的其他订单也要留量。原管控和调拨按实物取并集，
 * 已从总量剔除的维护件不能再占一台，装车清单中的每件还要单独核实。 */
async function serialCapacity(tx: DispatchTx, actor: DispatchActor, locationId: string, pools: Map<string, Pool>,
  loading: Map<string, DispatchCargo>, now: Date) {
  const groups = [...pools].filter(([, pool]) => pool.inventoryMode === RentalInventoryMode.Serialized).map(([id]) => id);
  if (!groups.length) return;
  const { tenantId, workspaceId } = actor;
  const assets = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, locationId, itemGroupId: { in: groups },
    status: { in: ["AVAILABLE", "RESERVED", "RENTED"] } }, select: { id: true, itemGroupId: true }, take: factLimit + 1 });
  if (assets.length > factLimit) throw new ServiceUnavailableException("装车单件库存超出本次完整核对范围");
  const holds = await readWaitlistAssetHolds(tx, tenantId, workspaceId, assets.map(row => row.id), now);
  const held = new Set(holds.map(row => row.id));
  const eligible = new Set<string>();
  for (const asset of assets) {
    if (held.has(asset.id)) continue;
    eligible.add(asset.id);
    pools.get(asset.itemGroupId)!.units.add(asset.id);
  }
  if (holds.some(row => row.missingAssignment && loading.has(row.id)))
    throw new ServiceUnavailableException("装车单件当前占用与原分配不符，请先核对");
  for (const id of loading.keys()) if (!eligible.has(id))
    throw new ConflictException("送出实物仍有未解除的原工单、归还处置或地点状态变化");
  const controls = await readAssetControlReservations(tx, tenantId, workspaceId, [...eligible]);
  for (const row of controls) {
    const period = loading.get(row.assetIds[0])?.period;
    if (period && row.startAt < period.endAt && period.startAt < row.endAt)
      throw new ConflictException("送出实物存在原管控或仍在调拨途中，请回原订单核对");
    pools.get(row.itemGroupId)!.periods.push(row);
  }
}

function requiredUnits(mode: RentalInventoryMode, rows: Occupancy[], units: ReadonlySet<string>, startAt: string, endAt: string) {
  if (mode === RentalInventoryMode.Serialized) return serializedReservationLoad(rows, units, startAt, endAt).required;
  if (mode === RentalInventoryMode.Consumable) return rows.reduce((sum, row) => sum + row.quantity, 0);
  return peakReservedQuantity(rows, startAt, endAt);
}

/** 同车各单的还货店、履约方式和截止可能不同。先核全池，再按每单授权窗核剩余供给。
 * 同一机号在该窗已被排除时，它的管控或本车另一单已获准的实物占用只扣一次。 */
function checkSupplyLimits(pool: Pool, poolKey: string, quantity: number, required: number,
  cargo: Map<string, DispatchCargo>, limits: Map<string, SupplyLimit>) {
  for (const orderId of pool.orders.keys()) {
    const limit = limits.get(orderId);
    if (!limit) continue;
    const { blockedAssets, withheld } = limit;
    const units = blockedAssets.size ? new Set([...pool.units].filter(id => !blockedAssets.has(id))) : pool.units;
    const capacity = quantity - (withheld.get(poolKey) ?? 0) - (pool.units.size - units.size);
    if (required <= capacity) continue;
    const { startAt, endAt } = cargo.get(orderId)!.period;
    const rows = pool.units.size ? pool.periods.map(row => {
      if (row.otherOrder || !row.assetIds?.length) return row;
      const assetIds = row.assetIds.filter(id => !blockedAssets.has(id));
      return { ...row, assetIds, quantity: row.quantity - (row.assetIds.length - assetIds.length) };
    }) : pool.periods;
    const peak = requiredUnits(pool.inventoryMode, rows, units, startAt, endAt);
    if (peak > capacity) throw new ConflictException("装车至归还周转的同池供给不足，请核对原预占和合作授权");
  }
}

export async function checkDispatchInventory(tx: DispatchTx, actor: DispatchActor, services: DispatchServices,
  locationId: string, cargo: Map<string, DispatchCargo>, writing: boolean) {
  if (!cargo.size) return;
  const { tenantId, workspaceId } = actor;
  const pools = new Map<string, Pool>();
  for (const { order } of cargo.values()) {
    for (const row of order.reservations) {
      if (row.status !== "CONFIRMED" || row.releasedQuantity === row.quantity) continue;
      const inventoryMode = inventoryModeFor(row.itemGroup.inventoryMode);
      const pool = pools.get(row.itemGroupId) ?? { inventoryMode, orders: new Map<string, number>(), units: new Set<string>(), periods: [] };
      if (row.locationId !== locationId || pool.inventoryMode !== inventoryMode) throw new ConflictException("装车库存池来源不一致");
      pool.orders.set(order.id, (pool.orders.get(order.id) ?? 0) + row.quantity - row.releasedQuantity);
      pools.set(row.itemGroupId, pool);
    }
  }
  if (!pools.size) throw new ConflictException("原装车清单缺少有效预占");
  const targets = [...pools].map(([itemGroupId, pool]) => ({ itemGroupId, inventoryMode: pool.inventoryMode }));
  const facts = services.foundation.coreFacts;
  if (writing) await facts.lockInventoryTargets(tenantId, locationId, targets, tx);
  const project = await facts.partnerSupply(tenantId, workspaceId, targets.map(({ itemGroupId }) => ({ itemGroupId, locationId })), tx);
  const loading = new Map<string, DispatchCargo>();
  const limits = new Map<string, SupplyLimit>();
  for (const entry of cargo.values()) {
    const { order, items, period } = entry;
    const mode = order.fulfillmentMode;
    if (mode !== "delivery" && mode !== "onsite_delivery") throw new ConflictException("须按原自营配送方式核对供给");
    const window: PartnerWindow = { ...period, fulfillmentMode: mode, returnLocationId: order.returnLocationId ?? locationId };
    const { blockedAssets, withheld } = project(window);
    if (blockedAssets.size || withheld.size) limits.set(order.id, { blockedAssets, withheld });
    for (const item of items) {
      if (item.assetId) {
        if (blockedAssets.has(item.assetId)) throw new ConflictException("本次装车和周转时段超出原实物经营授权");
        if (loading.has(item.assetId)) throw new ConflictException("同一实物在多个订单重复装载");
        loading.set(item.assetId, entry);
      }
      if (!pools.get(item.itemGroupId)?.orders.has(order.id)) throw new ConflictException("原装车清单缺少有效预占");
    }
  }
  const ids = targets.filter(row => row.inventoryMode !== RentalInventoryMode.Serialized).map(row => row.itemGroupId);
  // 原运输和隔离均按数据库时间登记，缓冲与软预占到期沿同一时钟裁定。
  const now = new Date(await dispatchClock(tx));
  const balances = await readWaitlistBalances(tx, tenantId, workspaceId, locationId, ids, now);
  const available = new Map(balances.map(row => [row.itemGroupId, row.onHandQuantity - row.maintenanceQuantity]));
  await serialCapacity(tx, actor, locationId, pools, loading, now);
  const [first, ...additional] = [...cargo.values()].map(entry => entry.period);
  const consumableIds = targets.filter(row => row.inventoryMode === RentalInventoryMode.Consumable).map(row => row.itemGroupId);
  const reservations = await readWaitlistReservations(tx, tenantId, workspaceId, locationId, [...pools.keys()],
    { ...first, additional, consumableIds }, now, factLimit);
  if (reservations.length > factLimit) throw new ServiceUnavailableException("装车预占超出本次完整核对范围");
  // 本车沿逐件交接核定。其余订单仅批取查货窗口内同池的原分配，不逐件加载其它客户的历史。
  const otherSerial = reservations.filter(row => !cargo.has(row.order.id)
    && pools.get(row.itemGroupId)?.inventoryMode === RentalInventoryMode.Serialized);
  const [observed, otherAssignments] = await Promise.all([
    checkOtherLoads(tx, actor, loading, cargo, reservations, now),
    readReservationAssetIds(tx, tenantId, workspaceId, otherSerial, factLimit)
  ]);
  for (const row of reservations) {
    const orderId = row.order.id, quantity = row.quantity - row.releasedQuantity;
    if (!quantity) continue;
    const pool = pools.get(row.itemGroupId)!;
    const entry = cargo.get(orderId);
    const assigned = (entry ? observed.byReservation : otherAssignments).get(row.id);
    if (entry) {
      if (row.status !== "CONFIRMED" || !pool.orders.has(orderId)) throw new ConflictException("装车单据与原预占状态不符");
      if (pool.inventoryMode === RentalInventoryMode.Serialized && assigned?.length !== quantity)
        throw new ServiceUnavailableException("装车单件与原预占的实物份额无法对平");
      pool.orders.set(orderId, pool.orders.get(orderId)! - quantity);
    }
    // 发出待签、交回待验和逾期由原预占延长。已签收且按期在租的份额只占实际租期及周转，出发再核。
    for (const { period, quantity: amount, assetIds } of reservationPeriods(row, now, observed, assigned)) {
      if (entry && entry.period.startAt < period.startAt) period.startAt = entry.period.startAt;
      if (entry && entry.period.endAt > period.endAt) period.endAt = entry.period.endAt;
      pool.periods.push({ ...period, quantity: amount, assetIds, otherOrder: !entry });
    }
  }
  for (const [id, pool] of pools) {
    const { inventoryMode, orders, periods: rows } = pool;
    const quantity = inventoryMode === RentalInventoryMode.Serialized ? pool.units.size : available.get(id);
    if (quantity === undefined || [...orders.values()].some(value => value !== 0))
      throw new ServiceUnavailableException("装车数量缺少对应的原余额或原预占");
    const periods = [...orders.keys()].map(key => cargo.get(key)!.period);
    const startAt = periods.reduce((first, row) => row.startAt < first ? row.startAt : first, periods[0].startAt);
    const endAt = periods.reduce((last, row) => row.endAt > last ? row.endAt : last, periods[0].endAt);
    const required = requiredUnits(inventoryMode, rows, pool.units, startAt, endAt);
    if (required > quantity)
      throw new ConflictException("从装车到归还周转的同池数量不足，请核对原预占、养护及在途份额");
    if (limits.size) checkSupplyLimits(pool, partnerPoolKey({ locationId, itemGroupId: id }), quantity, required, cargo, limits);
  }
}

function inventoryModeFor(mode: string) {
  if (mode === "SERIALIZED") return RentalInventoryMode.Serialized;
  if (mode === "QUANTITY") return RentalInventoryMode.Quantity;
  if (mode === "CONSUMABLE") return RentalInventoryMode.Consumable;
  throw new ConflictException("套装须按原实际组成核对装车库存");
}
