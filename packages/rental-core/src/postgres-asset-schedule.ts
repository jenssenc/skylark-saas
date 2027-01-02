/** 原库存事实的有界排班读取。调用方提供同一 RepeatableRead 事务，包含资产归属范围读取；
 * 只投影当前可见资产和获授权来源，不创建预占、工单或配置，也不代替提交时授权与库存复核。 */
import { ConflictException, ForbiddenException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import { RentalAssetStatus, RentalCoreOrderStatus, RENTAL_FULFILLMENT_MODES, RENTAL_WORK_ORDER_TYPES } from "./contracts";
import type { RentalAssetSchedule, RentalAssetScheduleEntry, RentalAssetScheduleQuery } from "./asset-schedule";
import { peakReservedQuantity, reservedQuantityPeriods } from "./occupancy";
import { serializedReservationLoad } from "./inventory-capacity";
import { rentalOrderDueAt } from "./carrier-shipment";
import { readReservationLoads, reservationPeriods } from "./postgres-dispatch-occupancy";
import { activeReservationFilter, readReservationAssetIds } from "./postgres-inventory-reservations";
import { isRentalCapacityStatus } from "./allocation-policy";
import { readWaitlistAssetHolds } from "./postgres-waitlist-matching";
import { readAssetTransfers, assetTransferPeriods } from "./postgres-asset-transfer-read";
import { readAssetControls } from "./postgres-asset-control-read";
import { assetControlOccupancies } from "./asset-control-policy";

const FACT_LIMIT = 10000;
const ASSET_LIMIT = 2000;
const PAGE_SIZE = 50;
type Scope = {
  assets: Prisma.RentalAssetWhereInput;
  orders: Prisma.RentalOrderWhereInput;
  workOrders: Prisma.RentalWorkOrderWhereInput;
  readOrders: boolean;
  readWorkOrders: boolean;
};

function grouped<T, K>(rows: readonly T[], keyOf: (row: T) => K) {
  const index = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const entries = index.get(key);
    if (entries) entries.push(row);
    else index.set(key, [row]);
  }
  return index;
}

export async function readRentalAssetSchedule<Tx extends RentalCoreFactTransaction>(
  client: Tx, contacts: RentalCoreFactContacts<Tx>, tenantId: string, workspaceId: string,
  query: RentalAssetScheduleQuery, scope: Scope,
): Promise<Omit<RentalAssetSchedule, "timeZone">> {
  const identity = structuredClone(contacts.getRequestIdentity());
  const locationIds = structuredClone(contacts.getRequestLocationIds());
  const current = async () => {
    if (!identity?.userId || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId || identity.isSaasAdmin
      || identity.audience === "client" || !isDeepStrictEqual(identity, contacts.getRequestIdentity())
      || !isDeepStrictEqual(locationIds, contacts.getRequestLocationIds())
      || await contacts.resolveWorkspaceId(client, tenantId) !== workspaceId)
      throw new ForbiddenException("排班读取缺少当前身份或经营范围已变化");
  };
  await current();
  if (query.locationId && locationIds !== undefined && !locationIds.includes(query.locationId))
    throw new ForbiddenException("排班地点不可访问");
  const now = new Date(), from = Date.parse(query.startAt), to = Date.parse(query.endAt);
  const [assets, locations] = await Promise.all([
    client.rentalAsset.findMany({ where: { AND: [{ tenantId, workspaceId, itemGroup: { inventoryMode: "SERIALIZED" },
      ...(query.locationId ? { locationId: query.locationId } : {}), ...(query.itemGroupId ? { itemGroupId: query.itemGroupId } : {}) }, scope.assets] },
      select: { id: true, tenantId: true, workspaceId: true, assetNo: true, status: true, itemGroupId: true, locationId: true,
        itemGroup: { select: { name: true, status: true } }, location: { select: { name: true } } },
      orderBy: [{ assetNo: "asc" }, { id: "asc" }], take: ASSET_LIMIT + 1 }),
    client.rentalFulfillmentLocation.findMany({ where: { tenantId, workspaceId,
      ...(locationIds === undefined ? {} : { id: { in: locationIds } }) }, select: { id: true, name: true }, orderBy: { id: "asc" }, take: ASSET_LIMIT + 1 })
  ]);
  const groups = await client.rentalItemGroup.findMany({ where: { tenantId, workspaceId, inventoryMode: "SERIALIZED",
    ...(query.itemGroupId ? { id: query.itemGroupId } : {}),
    ...(identity?.dataScope === "own" ? { AND: [{ id: { in: [...new Set(assets.map(row => row.itemGroupId))] } }] } : {}) },
    select: { id: true, name: true, status: true }, orderBy: { id: "asc" }, take: ASSET_LIMIT + 1 });
  if ([assets, locations, groups].some(rows => rows.length > ASSET_LIMIT)) throw new ServiceUnavailableException("排班资产超出读取上限，请缩小地点或型号范围");
  if (assets.some(row => row.tenantId !== tenantId || row.workspaceId !== workspaceId
    || locationIds !== undefined && !locationIds.includes(row.locationId))) throw new ConflictException("排班资产来源变化");
  const itemGroupIds = groups.map(row => row.id);
  const selectedLocations = new Map(locations.filter(row => !query.locationId || row.id === query.locationId).map(row => [row.id, row]));
  // Buffers live in each order's frozen rule. A raw date filter could drop an
  // overlapping preparation period, so read the bounded active set before clipping.
  const reservations = itemGroupIds.length ? await client.rentalReservation.findMany({
    where: { tenantId, workspaceId, itemGroupId: { in: itemGroupIds },
      AND: [activeReservationFilter(now),
        { OR: [{ locationId: { in: [...selectedLocations.keys()] } }, { order: { allocations: { some: { assetId: { in: assets.map(row => row.id) },
          status: { in: ["pre_assigned", "locked", "allocated", "picked_up"] } } } } }] }
      ] },
    select: { id: true, tenantId: true, workspaceId: true, orderId: true, itemGroupId: true, locationId: true,
      quantity: true, releasedQuantity: true, startAt: true, endAt: true, status: true,
      order: { select: { id: true, tenantId: true, workspaceId: true, orderNo: true, fulfillmentMode: true, ruleSnapshot: true } } },
    orderBy: { id: "asc" }, take: FACT_LIMIT + 1
  }) : [];
  if (reservations.length > FACT_LIMIT)
    throw new ServiceUnavailableException("排班预占超出读取上限，不能按部分事实展示空闲");
  if (reservations.some(row => row.tenantId !== tenantId || row.workspaceId !== workspaceId
    || row.order.tenantId !== tenantId || row.order.workspaceId !== workspaceId)) throw new ConflictException("排班预占来源变化");
  const page = query.page ?? 1;
  const filtered = assets.filter(row => (!query.assetId || row.id === query.assetId) && (!query.status || row.status.toLowerCase() === query.status)
    && (!query.keyword || row.assetNo.toLocaleLowerCase().includes(query.keyword.trim().toLocaleLowerCase())));
  const visible = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const visibleIds = visible.map(row => row.id);
  const controls = await readAssetControls(client, tenantId, workspaceId, assets.map(row => row.id));
  const transfers = await readAssetTransfers(client, tenantId, workspaceId, assets.map(row => row.id));
  const visibleControls = controls.filter(control => visibleIds.includes(control.assetId) && control.status !== "cancelled"
    && Date.parse(control.startAt) < to && (!control.endedAt || Date.parse(control.endedAt) > from));
  const controlWorkOrderIds = [...new Set(visibleControls.flatMap(control => control.workOrderId ? [control.workOrderId] : []))];
  const orderIds = [...new Set(reservations.map(row => row.orderId))];
  const operable = assets.filter(row => isRentalCapacityStatus(row.status.toLowerCase() as RentalAssetStatus));
  const [orders, workOrders, assignments, loads, holds] = await Promise.all([
    scope.readOrders && orderIds.length ? client.rentalOrder.findMany({ where: { AND: [{ tenantId, workspaceId, id: { in: orderIds } }, scope.orders] },
      select: { id: true, status: true, fulfillmentMode: true, startAt: true, endAt: true, effectiveEndAt: true,
        actualRentalStartAt: true, carrierRentalDueAt: true }, take: FACT_LIMIT + 1 }) : [],
    scope.readWorkOrders && visibleIds.length ? client.rentalWorkOrder.findMany({ where: { AND: [{ tenantId, workspaceId, assetId: { in: visibleIds },
      status: { not: "cancelled" }, OR: [
        { createdAt: { lt: new Date(to) }, OR: [{ status: { not: "completed" } }, { reviewedAt: null }, { reviewedAt: { gt: new Date(from) } }] },
        // 验收不自动解除管控。仍显示的管控可读取原工单负责人，但继续受同一工单权限/对象范围约束。
        ...(controlWorkOrderIds.length ? [{ id: { in: controlWorkOrderIds } }] : [])
      ] }, scope.workOrders] },
      select: { id: true, assetId: true, workNo: true, type: true, status: true, assigneeName: true, createdAt: true, reviewedAt: true },
      orderBy: { id: "asc" }, take: FACT_LIMIT + 1 }) : [],
    readReservationAssetIds(client, tenantId, workspaceId, reservations, FACT_LIMIT),
    readReservationLoads(client, tenantId, workspaceId, now, reservations),
    readWaitlistAssetHolds(client, tenantId, workspaceId, operable.map(row => row.id), now)
  ]);
  const held = new Map(holds.map(row => [row.id, row]));
  if ([orders, workOrders].some(rows => rows.length > FACT_LIMIT)) throw new ServiceUnavailableException("排班来源超出读取上限");
  const readableOrders = new Map(orders.map(row => {
    const status = Object.values(RentalCoreOrderStatus).find(status => status === row.status.toLowerCase());
    const fulfillmentMode = RENTAL_FULFILLMENT_MODES.find(mode => mode === row.fulfillmentMode);
    if (!status || !fulfillmentMode) throw new ConflictException("排班订单状态或履约方式无法识别");
    // 承运签收会平移租期，排班中的原单截止与保存预占时取同一依据。
    return [row.id, { status, fulfillmentMode, effectiveEndAt: rentalOrderDueAt(row) }] as const;
  }));
  const facts = reservations.flatMap((row, index) => {
    const assigned = assignments.get(row.id) ?? [];
    const order = readableOrders.get(row.orderId);
    return reservationPeriods(row, now, loads, assigned).map(({ quantity, assetIds, period, loading }, part) => {
      // 未签收或已交给司机、承运人的物品继续占用库存，物流延迟不能显示为客户逾期。
      const overdue = !loading?.awaitingIntake && (row.status === "FULFILLED" || !!loading?.departed) && row.endAt <= now;
      const entry: RentalAssetScheduleEntry = {
        id: part ? `reservation-${index}-${part}` : `reservation-${index}`, kind: row.status === "FULFILLED" ? "rental" : "reservation",
        startAt: row.startAt.toISOString(), endAt: overdue || loading?.awaitingIntake ? null : row.endAt.toISOString(),
        plannedEndAt: row.endAt.toISOString(), overdue,
        source: order ? "order" : "restricted", ...(order ? { sourceId: row.orderId, sourceNo: row.order.orderNo, order } : {}),
        bufferBasis: row.order.ruleSnapshot ? "historical_rule" : "legacy_missing"
      };
      return { row, quantity, assetIds, period, entry, unassigned: Math.max(0, quantity - assetIds.length) };
    });
  }).filter(fact => fact.quantity > 0 && Date.parse(fact.period.startAt) < to && Date.parse(fact.period.endAt) > from);
  const overlap = (entry: RentalAssetScheduleEntry) => (entry.startAt === null || Date.parse(entry.startAt) < to)
    && (entry.endAt === null || Date.parse(entry.endAt) > from);
  const assignedByAsset = new Map(visibleIds.map(id => [id, [] as typeof facts]));
  for (const fact of facts) for (const id of fact.assetIds) assignedByAsset.get(id)?.push(fact);
  const transfersByAsset = grouped(transfers, row => row.assetId);
  const controlsByAsset = grouped(visibleControls, row => row.assetId);
  const linkedWork = new Set(controls.map(control => control.workOrderId));
  const workByAsset = grouped(workOrders, work => work.assetId);
  let overlapCount = 0;
  const rows = visible.map(asset => {
    const entries: RentalAssetScheduleEntry[] = [];
    const assigned = assignedByAsset.get(asset.id)!;
    const overlaps = reservedQuantityPeriods(assigned.map(fact => ({ ...fact.period, quantity: 1 })), query.startAt, query.endAt)
      .filter(period => period.quantity > 1).map(({ startAt, endAt, quantity }) => ({ startAt, endAt, reservationCount: quantity }));
    overlapCount += overlaps.length;
    if (overlapCount > FACT_LIMIT) throw new ServiceUnavailableException("排班重叠时段超出读取上限，请缩小时间或资产范围");
    for (const fact of assigned) {
      entries.push(fact.entry);
      if (Date.parse(fact.period.startAt) < Date.parse(fact.entry.startAt!)) entries.push({ ...fact.entry,
        id: `${fact.entry.id}-preparation`, kind: "preparation", startAt: fact.period.startAt, endAt: fact.entry.startAt, overdue: false });
      if (fact.entry.endAt && Date.parse(fact.period.endAt) > Date.parse(fact.entry.endAt)) entries.push({ ...fact.entry,
        id: `${fact.entry.id}-turnaround`, kind: "turnaround", startAt: fact.entry.endAt, endAt: fact.period.endAt, overdue: false });
    }
    for (const transfer of transfersByAsset.get(asset.id) ?? []) {
      const readable = locationIds === undefined || [transfer.fromLocationId, transfer.toLocationId].every(id => locationIds.includes(id));
      entries.push({ id: `transfer-${entries.length}`, kind: "transfer", source: readable ? "asset_transfer" : "restricted",
        ...(readable ? { sourceId: transfer.id, sourceNo: `${transfer.fromLocationName} → ${transfer.toLocationName}` } : {}),
        startAt: transfer.dispatchedAt, endAt: transfer.endedAt ?? null, plannedEndAt: transfer.plannedArrivalAt, status: transfer.status,
        overdue: transfer.status === "in_transit" && Boolean(transfer.plannedArrivalAt && Date.parse(transfer.plannedArrivalAt) < now.getTime()) });
    }
    const assetWork = workByAsset.get(asset.id) ?? [];
    for (const control of controlsByAsset.get(asset.id) ?? []) {
      const workOrder = assetWork.find(work => work.id === control.workOrderId);
      entries.push({ id: `control-${control.id}`, kind: "manual_control", source: "asset_control", sourceId: control.id,
        sourceNo: control.policy.name, startAt: control.startAt, endAt: control.endedAt ?? null, plannedEndAt: control.plannedEndAt,
        status: control.status, assigneeName: control.workOrderId ? workOrder?.assigneeName ?? undefined : control.assigneeName,
        overdue: control.status === "active" && Boolean(control.plannedEndAt && Date.parse(control.plannedEndAt) < now.getTime()) });
    }
    for (const work of assetWork) {
      if (linkedWork.has(work.id)) continue;
      const workOrderType = RENTAL_WORK_ORDER_TYPES.find(type => type === work.type);
      if (!workOrderType) throw new ConflictException("排班养护工单类型无法识别");
      entries.push({ id: `work-${work.id}`, kind: "work_order", workOrderType,
        startAt: work.createdAt.toISOString(), endAt: work.status === "completed" ? work.reviewedAt?.toISOString() ?? null : null,
        source: "work_order", sourceId: work.id, sourceNo: work.workNo, status: work.status, assigneeName: work.assigneeName ?? undefined, overdue: false });
    }
    const status = asset.status.toLowerCase() as RentalAssetStatus;
    // Current status has no reliable start/finish interval. Keep it explicit;
    // neither work-order creation nor updatedAt proves when this hold began.
    if (!isRentalCapacityStatus(status) || held.get(asset.id)?.missingAssignment) {
      entries.push({ id: `hold-${asset.id}`, kind: "asset_hold", startAt: null, endAt: null, source: "asset_status", status, overdue: false });
    } else if (held.has(asset.id)) {
      // 整池必须排除未解除的原处置，工单号和经办人仍仅从上方获权明细投影。
      entries.push({ id: `hold-${asset.id}`, kind: "asset_hold", startAt: null, endAt: null, source: "restricted", overdue: false });
    }
    return { id: asset.id, assetNo: asset.assetNo, itemGroupId: asset.itemGroupId, itemGroupName: asset.itemGroup.name,
      locationId: asset.locationId, locationName: asset.location.name, status, entries: entries.filter(overlap), overlaps };
  });
  // 容量按整个可见范围核，不能随实物列表翻页。调拨和管控先按实物合并一次，再分给各自地点、型号池。
  const scopedFacts = facts.filter(fact => selectedLocations.has(fact.row.locationId));
  const poolKey = (row: { locationId: string; itemGroupId: string }) => `${row.locationId}\0${row.itemGroupId}`;
  const pairs = new Map([...assets, ...scopedFacts.map(fact => fact.row)].map(row => [poolKey(row), row]));
  const groupById = new Map(groups.map(group => [group.id, group]));
  const factsByPool = grouped(scopedFacts, fact => poolKey(fact.row));
  const eligibleByPool = grouped(operable.filter(row => !held.has(row.id)), poolKey);
  const transit = assetTransferPeriods(transfers.filter(row => row.status === "in_transit"));
  const holdsByAsset = grouped(assetControlOccupancies(controls, transit), row => row.assetId);
  const capacity = [...pairs].map(([key, asset]) => {
    const matching = factsByPool.get(key) ?? [];
    const eligible = eligibleByPool.get(key) ?? [];
    const operableQuantity = eligible.length;
    // 分开的空档不能拼成一台可连续交付的实物。峰值列仍按实际并发量展示。
    const reserved = matching.map(fact => ({ ...fact.period, quantity: fact.quantity, assetIds: fact.assetIds }));
    const holds = eligible.flatMap(row => holdsByAsset.get(row.id) ?? []).map(hold => ({ ...hold, assetIds: [hold.assetId] }));
    const { peak: occupiedPeak, required } = serializedReservationLoad([...reserved, ...holds],
      new Set(eligible.map(row => row.id)), query.startAt, query.endAt);
    const reservedPeak = holds.length ? peakReservedQuantity(reserved, query.startAt, query.endAt) : occupiedPeak;
    const controlPeak = reserved.length ? peakReservedQuantity(holds, query.startAt, query.endAt) : occupiedPeak;
    const unassignedPeak = peakReservedQuantity(matching.map(fact => ({ ...fact.period, quantity: fact.unassigned })), query.startAt, query.endAt);
    const group = groupById.get(asset.itemGroupId), location = selectedLocations.get(asset.locationId);
    if (!group || !location) throw new ConflictException("排班型号或地点来源缺失");
    const enabled = group.status === "enabled";
    return { itemGroupId: asset.itemGroupId, itemGroupName: group.name, locationId: asset.locationId, locationName: location.name,
      operableQuantity, reservedPeak, controlPeak, occupiedPeak, unassignedPeak, availableQuantity: enabled ? Math.max(0, operableQuantity - required) : 0,
      shortage: enabled ? Math.max(0, required - operableQuantity) : occupiedPeak, enabled };
  });
  await current();
  return { source: "persisted_inventory_facts", observedAt: now.toISOString(), startAt: query.startAt, endAt: query.endAt,
    page, pageSize: PAGE_SIZE, total: filtered.length, rows, locations,
    itemGroups: groups.map(row => ({ id: row.id, name: row.name })), capacity,
    unassigned: scopedFacts.filter(fact => fact.unassigned > 0).map(fact => ({ ...fact.entry,
      startAt: fact.period.startAt, endAt: fact.entry.endAt === null ? null : fact.period.endAt,
      itemGroupId: fact.row.itemGroupId, locationId: fact.row.locationId, quantity: fact.unassigned })) };
}
