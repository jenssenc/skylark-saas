/** 报价和库存共用必选组成、同池需求和峰值算法。快照、合作授权和占用锁由原调用方取得。 */
import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { RentalInventoryMode, type RentalQuoteInventoryBasis } from "./contracts";
import { isRentalCapacityStatus } from "./allocation-policy";
import { peakReservedQuantity, serializedOccupancyBounds, type SerializedOccupancy } from "./occupancy";
import type { ActiveReservationRow, RentalAvailabilitySnapshot } from "./postgres-core-facts";

type InventoryGroup = RentalQuoteInventoryBasis["groups"][number];

export function inventoryPoolDemand(groups: readonly InventoryGroup[], lines: readonly { itemGroupId?: string; quantity: number }[]) {
  const byId = new Map(groups.map(group => [group.id, group]));
  const demand = new Map<string, { group: InventoryGroup; quantity: number; indexes: number[] }>();
  for (const [index, line] of lines.entries()) {
    const group = line.itemGroupId && byId.get(line.itemGroupId);
    if (!group) throw new NotFoundException("标的分组不存在");
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) throw new BadRequestException("租赁数量必须是正整数");
    const targets = group.inventoryMode === RentalInventoryMode.Bundle
      ? group.bundleComponents.filter(component => !component.optional)
      : [{ itemGroupId: group.id, quantity: 1 }];
    for (const target of targets) {
      const part = byId.get(target.itemGroupId);
      if (!part) throw new NotFoundException("标的分组不存在");
      const pool = demand.get(part.id) ?? { group: part, quantity: 0, indexes: [] };
      pool.quantity += target.quantity * line.quantity;
      if (!Number.isSafeInteger(pool.quantity) || target.quantity <= 0) throw new BadRequestException("库存合并数量无效");
      pool.indexes.push(index);
      demand.set(part.id, pool);
    }
  }
  return demand;
}

export function poolReservedQuantity(reservations: readonly ActiveReservationRow[], itemGroupId: string,
  locationId: string, startAt?: string, endAt?: string) {
  const rows = reservations.filter(row => row.itemGroupId === itemGroupId && row.locationId === locationId);
  return startAt && endAt ? peakReservedQuantity(rows, startAt, endAt) : rows.reduce((sum, row) => sum + row.quantity, 0);
}

type SerialHold = Pick<ActiveReservationRow, "quantity" | "startAt" | "endAt" | "assetIds">;

/** 分开保留瞬时峰值和整窗需留出的台数。不能把同一机号的多个空档拼成一笔连续供给。 */
export function serializedReservationLoad(rows: readonly SerialHold[], eligible: ReadonlySet<string>, startAt: string, endAt: string) {
  const from = Date.parse(startAt), to = Date.parse(endAt);
  if (!(from < to)) throw new ServiceUnavailableException("单件观察时段待核实");
  const holds: SerializedOccupancy[] = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row.quantity) || row.quantity < (row.assetIds?.length ?? 0))
      throw new ServiceUnavailableException("单件分配与预占数量无法对平");
    if (row.quantity === 0) continue;
    const start = Date.parse(row.startAt), end = Date.parse(row.endAt);
    if (!(start < end)) throw new ServiceUnavailableException("单件占用时段待核实");
    if (start >= to || end <= from) continue;
    // 已按权限或状态排除的机号不抵消本池仍须保留的原预占。
    holds.push({ start: Math.max(start, from), end: Math.min(end, to), quantity: row.quantity,
      assetIds: row.assetIds?.filter(id => eligible.has(id)) });
  }
  const { peak, minimum, sufficient } = serializedOccupancyBounds(holds);
  if (minimum !== sufficient) throw new ServiceUnavailableException("未配预占与实物连续空档尚未对平，请核对原排期");
  return { peak, required: minimum };
}

export function poolAvailableQuantity(snapshot: RentalAvailabilitySnapshot, group: Pick<InventoryGroup, "id" | "status" | "inventoryMode">,
  locationId: string, startAt: string, endAt: string) {
  if (group.status !== "enabled") return 0;
  if (group.inventoryMode === RentalInventoryMode.Serialized) {
    let total = 0;
    const eligible = new Set<string>(), excluded = new Set<string>();
    for (const asset of snapshot.assets) {
      if (asset.itemGroupId !== group.id || asset.locationId !== locationId) continue;
      if (!asset.waitlistHold && isRentalCapacityStatus(asset.status)) {
        total++;
        if (asset.id) eligible.add(asset.id);
      } else if (asset.id) excluded.add(asset.id);
    }
    // 已被状态剔除的实物不重复扣管控。即使分配到该件，客户原预占仍要留足数。
    const rows = snapshot.reservations.filter(row => row.itemGroupId === group.id && row.locationId === locationId
      && !(row.source === "asset_control" && !row.orderId && row.quantity === 1 && row.assetIds?.length === 1
        && excluded.has(row.assetIds[0])));
    return Math.max(0, total - serializedReservationLoad(rows, eligible, startAt, endAt).required);
  }
  if (group.inventoryMode === RentalInventoryMode.Bundle) throw new BadRequestException("套装必须按实际组成核对库存");
  const stock = snapshot.stocks.find(row => row.itemGroupId === group.id && row.locationId === locationId);
  const reserved = group.inventoryMode === RentalInventoryMode.Consumable
    ? poolReservedQuantity(snapshot.reservations, group.id, locationId)
    : poolReservedQuantity(snapshot.reservations, group.id, locationId, startAt, endAt);
  return Math.max(0, (stock?.onHandQuantity ?? 0) - (stock?.maintenanceQuantity ?? 0) - reserved);
}
