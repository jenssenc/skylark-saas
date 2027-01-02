/** 员工承运进度只经获权调度来源读取。领取与回仓仍由原订单检查办理。 */
import type { RentalOrder } from "@rental-os/shared";
import type { DispatchOrigin } from "@rental-os/rental-core/clients/staff";
import { dispatch } from "./dispatch";
import { cachedContext } from "../core/context";
import { can, currentSession } from "../core/session";
import { assetPageScopeKey } from "../pages/asset-ledger/exit-operation";

export type StaffCarrierOrder = Pick<RentalOrder, "id" | "tenantId" | "fulfillmentMode"> & { scope: string };
const carrierEventNames: Record<string, string> = {
  outbound_dispatched: "出库发运", customer_signed: "客户实际签收",
  customer_handoff: "客户交寄", warehouse_received: "仓库实际验收"
};
const carrierStages: Record<string, string> = {
  awaiting_signature: "原承运依据显示待客户签收",
  started: "原承运依据显示已开始计租",
  stopped: "原承运依据显示已止租，回仓实收与库存仍沿原检查核对"
};
export const carrierId = (value: unknown): value is string => typeof value === "string"
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u.test(value);

/** 明确时区并逐项检查日历值，不能把无时区文本或无效日期解释成设备时间。 */
export function carrierInstant(input: string): string {
  const value = input.trim();
  const parts = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.exec(value);
  const calendar = parts && new Date(parts[1] + "-" + parts[2] + "-" + parts[3] + "T00:00:00Z");
  if (!parts || !calendar || calendar.getUTCFullYear() !== Number(parts[1])
    || calendar.getUTCMonth() + 1 !== Number(parts[2]) || calendar.getUTCDate() !== Number(parts[3])
    || !Number.isFinite(Date.parse(value))) throw new Error("请填写原凭据上的实际时刻，包含秒及明确时区");
  return new Date(value).toISOString();
}

export function carrierOrderSnapshot(order: RentalOrder): StaffCarrierOrder | null {
  const scope = assetPageScopeKey();
  if (order.fulfillmentMode !== "carrier_shipping" || !scope || !can("rental-os:order:view")) return null;
  return { id: order.id, tenantId: order.tenantId, fulfillmentMode: order.fulfillmentMode, scope };
}

export function carrierOrderCurrent(order: StaffCarrierOrder): boolean {
  const session = currentSession(), context = cachedContext();
  return !!session && !session.user.mustChangePassword && !!context && context.workspaceId === session.currentWorkspaceId
    && session.tenant.tenantId === order.tenantId && order.scope === assetPageScopeKey()
    && order.fulfillmentMode === "carrier_shipping" && can("rental-os:order:view");
}
export function canReadCarrierProgress(order: StaffCarrierOrder): boolean {
  return carrierOrderCurrent(order) && can("rental-core:dispatch:view");
}

type CarrierParcel = NonNullable<DispatchOrigin["carrier"]>["parcels"][number];
function parcelContents(parcel: CarrierParcel, events: Map<string, DispatchOrigin["events"][number]>) {
  // 旧响应没有原清单。只消费原事件携带的份额，绝不从今天的订单分配回填。
  const contents = "contents" in parcel ? parcel.contents : undefined;
  if (!contents || typeof contents !== "object" || !("eventId" in contents) || !carrierId(contents.eventId)
    || !parcel.eventIds.includes(contents.eventId) || !("items" in contents)
    || !Array.isArray(contents.items) || !contents.items.length) return null;
  const event = events.get(contents.eventId);
  if (event?.verified !== true || event.type !== (parcel.direction === "outbound" ? "outbound_dispatched" : "customer_handoff")) return null;
  const allocations = new Set<string>(), assets = new Set<string>();
  const rows: { id: string; model: string; asset: string; quantity: number }[] = [];
  for (const item of contents.items as unknown[]) {
    if (!item || typeof item !== "object" || !("allocationId" in item) || !carrierId(item.allocationId)
      || !("itemGroupId" in item) || !carrierId(item.itemGroupId) || !("quantity" in item)
      || typeof item.quantity !== "number" || !Number.isSafeInteger(item.quantity) || item.quantity < 1
      || allocations.has(item.allocationId) || !("assetId" in item)
      || item.assetId !== null && (!carrierId(item.assetId) || assets.has(item.assetId) || item.quantity !== 1)) return null;
    allocations.add(item.allocationId);
    if (item.assetId) assets.add(item.assetId);
    rows.push({ id: item.allocationId, model: item.itemGroupId, asset: item.assetId ?? "数量库存", quantity: item.quantity });
  }
  return rows;
}

export async function readCarrierProgress(order: StaffCarrierOrder) {
  const check = () => { if (!canReadCarrierProgress(order)) throw new Error("当前原订单或调度查看范围已变化，请重新读取"); };
  check();
  const origin = await dispatch.origin({ kind: "carrier", orderId: order.id });
  check();
  if (origin.source?.kind !== "carrier" || origin.source.orderId !== order.id
    || !/^[a-f0-9]{64}$/u.test(origin.sourceHash) || !Array.isArray(origin.events)
    || !Array.isArray(origin.gaps) || origin.gaps.some(value => typeof value !== "string"))
    throw new Error("本单承运来源或进度依据不可核对");
  const events = new Map<string, DispatchOrigin["events"][number]>();
  const rows = origin.events.map(event => {
    if (!carrierId(event.id) || events.has(event.id) || typeof event.type !== "string")
      throw new Error("本单承运原事件不可核对");
    const time = carrierInstant(event.occurredAt);
    events.set(event.id, event);
    return { id: event.id, title: carrierEventNames[event.type] ?? "承运原事件", time,
      verification: event.verified === true ? "原事件依据已核" : "原事件依据待核" };
  });
  const parcels = (origin.carrier?.parcels ?? []).map((parcel, index) => {
    if (!parcel || !["outbound", "collection"].includes(parcel.direction) || typeof parcel.carrierName !== "string"
      || typeof parcel.trackingNumber !== "string" || !Array.isArray(parcel.eventIds)
      || !parcel.eventIds.length || new Set(parcel.eventIds).size !== parcel.eventIds.length
      || parcel.eventIds.some(id => !events.has(id))) throw new Error("本单承运包裹关联不可核对");
    const contents = parcelContents(parcel, events);
    return { id: String(index), direction: parcel.direction === "outbound" ? "去程包裹" : "返程包裹",
      carrier: parcel.carrierName, tracking: parcel.trackingNumber, contents: contents ?? [], missing: contents === null };
  });
  return { rows, parcels, gaps: [...new Set(origin.gaps)],
    status: carrierStages[origin.status] ?? "承运进度依据待核", missingParcels: !origin.carrier || !parcels.length };
}
