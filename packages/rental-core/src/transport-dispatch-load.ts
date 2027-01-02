/** 按实际站序校验逐段在车载荷。空驶、等待、装卸仍占用人员和车辆，所有时长按原瞬间连续计算。 */
import { ConflictException } from "@nestjs/common";
import type { RentalReservation } from "./contracts";
import type { DispatchItem, DispatchPlan, DispatchPreview, DispatchResource, TransportLoad } from "./transport-dispatch";

export type DispatchStop = DispatchPlan["stops"][number];
const dimensions = ["pieces", "grams", "cubicCentimeters"] as const;
const zero = (): TransportLoad => ({ pieces: 0, grams: 0, cubicCentimeters: 0 });
const minute = 60000;

type OriginalHold = Pick<RentalReservation, "id" | "orderLineId" | "itemGroupId" | "locationId">;

/** 原实收按预占号或原行、型号生成处置键。换回原型号后要在全部预占中判重，
 * 不能用当前机号的型号补一条既无型号又无预占号的旧分配。 */
export function dispatchReservationLookup<T extends OriginalHold>(order: { fulfillmentLocationId: string; reservations: readonly T[] }) {
  const byId = new Map<string, T>();
  const byLine = new Map<string, T | null>();
  for (const row of order.reservations) {
    byId.set(row.id, row);
    const key = JSON.stringify([row.orderLineId, row.itemGroupId]);
    byLine.set(key, byLine.has(key) ? null : row);
  }
  return (part: { orderLineId: string; itemGroupId?: string | null; assetId?: string | null },
    metadata?: { reservationId?: string; locationId?: string } | null) => {
    const row = metadata?.reservationId === undefined
      ? byLine.get(JSON.stringify([part.orderLineId, part.itemGroupId]))
      : byId.get(metadata.reservationId);
    if (!row || row.orderLineId !== part.orderLineId || row.locationId !== order.fulfillmentLocationId
      || metadata?.locationId !== undefined && metadata.locationId !== row.locationId
      || (part.itemGroupId == null ? !part.assetId : row.itemGroupId !== part.itemGroupId)) return;
    return row;
  };
}

/** 同一份核定可按日拆成多个连续时段。覆盖范围按半开区间推进，不能跨过中间的空档。 */
export function coversDispatchInterval(from: number, to: number, intervals: { from: number; to: number }[]) {
  let covered = from;
  for (const interval of intervals.sort((a, b) => a.from - b.from)) {
    if (interval.from > covered) return false;
    covered = Math.max(covered, interval.to);
    if (covered >= to) return true;
  }
  return false;
}

export function requireDispatchGoods(goods: DispatchStop["goods"], items: Pick<DispatchItem, "allocationId" | "quantity">[], complete: boolean) {
  const remaining = new Map(items.map(row => [row.allocationId, row.quantity]));
  if (remaining.size !== items.length) throw new ConflictException("同一原分配不得重复装载或回收");
  for (const row of goods) {
    const available = remaining.get(row.allocationId);
    if (!available || row.quantity > available || complete && row.quantity !== available)
      throw new ConflictException("物品或数量与原分配不符，请回原订单核对");
    remaining.delete(row.allocationId);
  }
  if (complete && remaining.size) throw new ConflictException("本次实物核对缺件");
}

export function dispatchLoad(plan: DispatchPlan, driver: Extract<DispatchResource, { kind: "driver" }>,
  capacity: Extract<DispatchResource, { kind: "capacity" }>, carried?: {
    load: TransportLoad; qualifications: readonly string[]; handling: readonly string[];
  }) {
  const start = Date.parse(plan.startsAt);
  const legs: DispatchPreview["legs"] = [], peak = zero(), current = carried ? { ...carried.load } : zero();
  const visits: { from: number; to: number }[] = [];
  const requirements = new Set(carried?.qualifications);
  if (carried?.handling.some(code => !capacity.handling.includes(code))) throw new ConflictException("救援运力不满足已接收货物的装卸要求");
  const orderIds = new Set<string>();
  let count = 0;
  for (const stop of plan.stops) {
    if (orderIds.has(stop.source.orderId)) throw new ConflictException("同一原单的同趟货物应在同一站逐项核对");
    orderIds.add(stop.source.orderId);
    count += stop.goods.length;
    if (count > 1000) throw new ConflictException("此路线超过单次可核的 1000 条分配，请分批安排");
    if (stop.requiredHandling.some(code => !capacity.handling.includes(code))) throw new ConflictException("运力不满足该站现场或装卸要求");
    for (const code of stop.requiredQualifications) requirements.add(code);
    if (stop.source.direction === "outbound") for (const key of dimensions) current[key] += stop.load[key];
  }
  let depart = start + plan.loadingMinutes * minute;
  visits.push({ from: start, to: depart });
  for (let index = 0; index <= plan.stops.length; index++) {
    const stop = plan.stops[index];
    for (const key of dimensions) {
      if (current[key] < 0 || current[key] > capacity.limits[key]) throw new ConflictException(`第${index + 1}段超出核定件数、重量或容积`);
      peak[key] = Math.max(peak[key], current[key]);
    }
    const earliest = depart + (stop?.travelMinutes ?? plan.returnMinutes) * minute;
    const arrival = stop ? Date.parse(stop.arrivalAt) : earliest;
    if (arrival < earliest) throw new ConflictException(`第${index + 1}站未留足行驶与装卸时间`);
    const next = arrival + (stop?.handlingMinutes ?? plan.unloadingMinutes) * minute;
    if (!Number.isSafeInteger(next) || next >= Date.UTC(2101, 0, 1)) throw new ConflictException("路线超出营业日历可核范围");
    legs.push({ fromStop: index, departAt: new Date(depart).toISOString(), earliestArrivalAt: new Date(earliest).toISOString(), load: { ...current } });
    visits.push({ from: arrival, to: next });
    if (stop) for (const key of dimensions) current[key] += (stop.source.direction === "outbound" ? -1 : 1) * stop.load[key];
    depart = next;
  }
  for (const resource of [driver, capacity]) {
    const shifts = resource.shifts.map(shift => ({ from: Date.parse(shift.startAt), to: Date.parse(shift.endAt) }));
    if (!resource.enabled || resource.locationId !== plan.locationId || !coversDispatchInterval(start, depart, shifts))
      throw new ConflictException("人员或运力当前未启用、地点不符或班次未覆盖装车至回仓卸货");
  }
  for (const code of requirements) if (!driver.qualifications.some(row => row.code === code
    && Date.parse(row.validFrom) <= start && Date.parse(row.validUntil) >= depart)) throw new ConflictException("人员资质未覆盖整条路线");
  return { startsAt: plan.startsAt, endsAt: new Date(depart).toISOString(), peak, legs, visits };
}
