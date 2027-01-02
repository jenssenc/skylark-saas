/** 原承运里程碑、在途占用与计租窗口规则；事件写入、当前授权及库存事务由原调用者处理。 */
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, type RentalCarrierShipmentEventType, type RentalOrder, type RentalOrderListQuery, type RentalOrderPage } from "./contracts";
import { serializedOccupancyBounds, type SerializedOccupancy } from "./occupancy";

export interface CarrierShipmentTimelineFact {
  type: RentalCarrierShipmentEventType;
  occurredAt: string | Date;
}

export interface CarrierShipmentEventAttempt {
  mode: string;
  orderStatus: string;
  eventType: RentalCarrierShipmentEventType;
  occurredAt: string | Date;
  events: CarrierShipmentTimelineFact[];
  now?: string | Date;
}

const timestamp = (value: string | Date) => value instanceof Date ? value.getTime() : Date.parse(value);

interface ShipmentPageEvent {
  orderId: string;
  type: string;
  occurredAt: Date;
  trackingNumber: string;
  carrierName: string;
  hasEvidence: boolean;
}

type ShipmentBillingStage = NonNullable<RentalOrderPage["shipments"]>[number]["billingStage"];

/** 只比对同一方向的两端。返程可另选承运商，也可沿用去程单号。 */
function sameParcel(start: ShipmentPageEvent, end: ShipmentPageEvent) {
  return start.carrierName === end.carrierName && start.trackingNumber === end.trackingNumber && start.occurredAt <= end.occurredAt;
}

/** 按整单核对原签收、交寄凭证和实际起租时间，缺失或冲突时留待核实。 */
export function shipmentBillingStage(events: readonly ShipmentPageEvent[], actualRentalStartAt?: string): ShipmentBillingStage {
  const milestones = new Map<string, ShipmentPageEvent>();
  for (const event of events) {
    if (event.orderId !== events[0].orderId || !event.hasEvidence || !event.carrierName?.trim() || !event.trackingNumber?.trim()
      || !Number.isFinite(event.occurredAt.getTime()) || milestones.has(event.type)
      || !RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.some(type => type === event.type)) return;
    milestones.set(event.type, event);
  }
  const dispatch = milestones.get("outbound_dispatched");
  if (!dispatch) return;
  if (!actualRentalStartAt) return events.length === 1 ? "awaiting_signature" : undefined;
  const signed = milestones.get("customer_signed");
  if (!signed || !sameParcel(dispatch, signed) || signed.occurredAt.getTime() !== timestamp(actualRentalStartAt)) return;
  const handoff = milestones.get("customer_handoff"), received = milestones.get("warehouse_received");
  if (!handoff) return received ? undefined : "started";
  if (received && !sameParcel(handoff, received)) return;
  return carrierBillableWindow({ signedAt: signed.occurredAt, handoffAt: handoff.occurredAt }) ? "stopped" : undefined;
}

/** 只在已核原里程碑后对照订单。交寄可以止租，实物回库仍要等同一退件的仓收和订单一起生效。 */
export function carrierHandoverMatchesOrder(order: {
  status: string; actualRentalStartAt: Date | null; carrierRentalDueAt: Date | null;
}, received: boolean) {
  const status = order.status.toLowerCase();
  if (!order.actualRentalStartAt) return !received && !order.carrierRentalDueAt && status === "ready_for_pickup";
  if (!Number.isFinite(order.actualRentalStartAt.getTime())
    || order.carrierRentalDueAt && !(order.actualRentalStartAt < order.carrierRentalDueAt)) return false;
  return received ? status === "settling" || status === "completed" : status === "renting" || status === "return_inspection";
}

/** 与 queryOrders 的订单字段匹配一致。仅命中运单号时，同单其它号码不出现在结果中。 */
function matchesOrder(order: RentalOrder, keyword: string) {
  return [order.orderNo, order.customerName, order.payerSubjectCustomerId, order.membershipSnapshot?.corporateCustomerName]
    .some(value => value?.includes(keyword)) || order.lines.some(line => line.itemGroupName.includes(keyword));
}

/** 对获权当页的倒序事件，先核整单计租，再按方向、号码、日期和最新状态投影。 */
export function shipmentPageEvents(
  rows: readonly ShipmentPageEvent[],
  direction: NonNullable<RentalOrderListQuery["shipment"]>,
  window: RentalOrderPage["shipmentWindow"],
  orders: readonly RentalOrder[],
  filters: Pick<RentalOrderListQuery, "shipmentStatus" | "keyword"> = {}
) {
  const byOrder = new Map<string, ShipmentPageEvent[]>();
  for (const event of rows) {
    const events = byOrder.get(event.orderId) ?? [];
    events.push(event);
    byOrder.set(event.orderId, events);
  }
  const keyword = filters.keyword?.trim();
  const trackingOnly = new Set<string>();
  const stages = new Map<string, ShipmentBillingStage>();
  for (const order of orders) {
    if (keyword && !matchesOrder(order, keyword)) trackingOnly.add(order.id);
    stages.set(order.id, shipmentBillingStage(byOrder.get(order.id) ?? [], order.actualRentalStartAt));
  }
  const period = window && { from: Date.parse(window.from), before: Date.parse(window.before) };
  const matches = new Map<string, boolean>();
  const shipments: NonNullable<RentalOrderPage["shipments"]> = [];
  // 发运与签收、交寄与仓收允许同刻。与 queryOrders 一致，先看实际交接，再沿用原登记顺序。
  const received = (row: ShipmentPageEvent) => row.type === "customer_signed" || row.type === "warehouse_received";
  const latestFirst = [...rows].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()
    || Number(received(b)) - Number(received(a)));
  for (const { orderId, type, occurredAt, trackingNumber, carrierName } of latestFirst) {
    if (!stages.has(orderId)) continue;
    const eventType = RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.find(value => value === type);
    if (!eventType) continue;
    const side = eventType === "customer_handoff" || eventType === "warehouse_received" ? "return" : "outbound";
    if (direction !== "all" && side !== direction) continue;
    if (keyword && trackingOnly.has(orderId) && !trackingNumber.includes(keyword)) continue;
    if (period || filters.shipmentStatus) {
      const key = JSON.stringify([orderId, side, trackingNumber]);
      if (!matches.has(key)) matches.set(key, (!filters.shipmentStatus || eventType === filters.shipmentStatus)
        && (!period || occurredAt.getTime() >= period.from && occurredAt.getTime() < period.before));
      if (!matches.get(key)) continue;
    }
    const billingStage = stages.get(orderId);
    shipments.push({ orderId, type: eventType, occurredAt: occurredAt.toISOString(), carrierName, trackingNumber,
      ...(billingStage ? { billingStage } : {}) });
  }
  return shipments;
}

/** 签收和仓库验收分别与取还检查/库存事务原子落库，不允许从普通时间线入口预写。 */
export function canRecordCarrierShipmentEventDirectly(type: RentalCarrierShipmentEventType): boolean {
  return type === "outbound_dispatched" || type === "customer_handoff";
}

/** 在运单已发出、仓库尚未实物验收期间，订单继续占用库存，禁止任何释放/改配写入。 */
export function carrierShipmentInventoryMutationBlocked(events: Array<{ type: string }>): boolean {
  return events.some((event) => event.type === "outbound_dispatched")
    && !events.some((event) => event.type === "warehouse_received");
}

/** 签收平移租期后，只比较与本单重叠的原预占。旧调用缺时段时仍按全部同时占用核对。 */
export function carrierSerializedCapacityConflict(input: {
  eligibleAssetIds: string[];
  currentOrderAssetIds: string[];
  overlappingReservations: Array<{ quantity: number; assetIds?: string[]; startAt?: string; endAt?: string }>;
}): boolean {
  const locked = new Set(input.currentOrderAssetIds);
  const alternatives = new Set(input.eligibleAssetIds.filter(id => !locked.has(id)));
  if (locked.size !== input.currentOrderAssetIds.length) return true;
  const holds: SerializedOccupancy[] = [];
  for (const { quantity, assetIds = [], startAt, endAt } of input.overlappingReservations) {
    if (!Number.isSafeInteger(quantity) || quantity < assetIds.length) return true;
    if (!quantity) continue;
    const start = startAt === undefined ? -Infinity : timestamp(startAt);
    const end = endAt === undefined ? Infinity : timestamp(endAt);
    if (!(start < end) || (startAt === undefined) !== (endAt === undefined)) return true;
    holds.push({ start, end, quantity, assetIds });
  }
  const assignedUntil = new Map<string, number>();
  const competing: SerializedOccupancy[] = [];
  for (const { start, end, quantity, assetIds = [] } of holds.sort((a, b) => a.start - b.start)) {
    const units: string[] = [];
    for (const id of assetIds) {
      const previous = assignedUntil.get(id);
      if (locked.has(id) || previous !== undefined && previous > start) return true;
      assignedUntil.set(id, end);
      if (alternatives.has(id)) units.push(id);
    }
    // 其他订单已有独立机号的份额不挤占本次候选。未落实机号的份额逐笔核完整空档。
    const required = quantity - assetIds.length + units.length;
    if (required) competing.push({ start, end, quantity: required, assetIds: units });
  }
  return serializedOccupancyBounds(competing).sufficient > alternatives.size;
}

export interface CarrierRentalOrderWindow {
  fulfillmentMode: string;
  startAt: string | Date;
  endAt: string | Date;
  effectiveEndAt?: string | Date | null;
  actualRentalStartAt?: string | Date | null;
  carrierRentalDueAt?: string | Date | null;
}

/** 所有逾期、资源占用和续租入口共用的当前归还时点。 */
export function rentalOrderDueAt(order: CarrierRentalOrderWindow): string {
  if (order.fulfillmentMode === "carrier_shipping") {
    if (order.carrierRentalDueAt) {
      const dueAt = timestamp(order.carrierRentalDueAt);
      if (Number.isFinite(dueAt)) return new Date(dueAt).toISOString();
    }
    if (order.actualRentalStartAt) {
      const actualStart = timestamp(order.actualRentalStartAt);
      const bookedStart = timestamp(order.startAt);
      const bookedDue = timestamp(order.effectiveEndAt ?? order.endAt);
      if (Number.isFinite(actualStart) && Number.isFinite(bookedStart) && Number.isFinite(bookedDue) && bookedDue > bookedStart) {
        return new Date(actualStart + bookedDue - bookedStart).toISOString();
      }
    }
  }
  const fallback = timestamp(order.effectiveEndAt ?? order.endAt);
  if (!Number.isFinite(fallback)) throw new Error("订单约定归还时间无效，需人工核对");
  return new Date(fallback).toISOString();
}

/** 首次客户签收将预约时长平移到真实起租时点；仅能在尚未起租时调用。 */
export function shiftedCarrierDueAt(order: CarrierRentalOrderWindow, actualStartAt: string | Date): string | undefined {
  const actualStart = timestamp(actualStartAt);
  const bookedStart = timestamp(order.startAt);
  const bookedDue = timestamp(order.effectiveEndAt ?? order.endAt);
  if (order.fulfillmentMode !== "carrier_shipping" || order.actualRentalStartAt || !Number.isFinite(actualStart)
    || !Number.isFinite(bookedStart) || !Number.isFinite(bookedDue) || bookedDue <= bookedStart) return undefined;
  return new Date(actualStart + bookedDue - bookedStart).toISOString();
}

/**
 * SHIP-01：纯时间线闸门。记录事件前检查订单状态与前序里程碑，避免用乱序/重复时间
 * 自动起租、止租或提前释放在途资源。
 */
export function carrierShipmentEventError(input: CarrierShipmentEventAttempt): string | undefined {
  if (input.mode !== "carrier_shipping") return "只有承运寄送订单可以登记承运里程碑";
  const occurredAt = timestamp(input.occurredAt);
  const now = timestamp(input.now ?? new Date());
  if (!Number.isFinite(occurredAt)) return "里程碑发生时间无效";
  if (!Number.isFinite(now) || occurredAt > now) return "里程碑发生时间不能晚于当前时间";

  // 不能从重复的旧里程碑任选一次，也不能以新登记补过已经发生的断点。同刻交接按业务阶段核对。
  const events = new Map<RentalCarrierShipmentEventType, number>();
  for (const row of input.events) {
    const at = timestamp(row.occurredAt);
    if (!Number.isFinite(at)) return "已有承运时间线包含无效时间，必须先人工核对";
    if (!RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.includes(row.type) || events.has(row.type))
      return "已有承运里程碑重复或类型不明，请先核对原运单";
    events.set(row.type, at);
  }
  const dispatchedAt = events.get("outbound_dispatched"), signedAt = events.get("customer_signed");
  const handoffAt = events.get("customer_handoff"), receivedAt = events.get("warehouse_received");
  if (signedAt !== undefined && (dispatchedAt === undefined || signedAt < dispatchedAt)
    || handoffAt !== undefined && (signedAt === undefined || handoffAt <= signedAt)
    || receivedAt !== undefined && (handoffAt === undefined || receivedAt < handoffAt))
    return "已有承运交接缺少前序原件或时序不符，请先核对原运单";

  if (input.eventType === "outbound_dispatched") {
    if (input.orderStatus !== "ready_for_pickup") return "只有已完成配货、待交承运商的订单才能登记发出";
    if (events.size) return "运单发出只能登记一次，且必须是首个承运里程碑";
    return undefined;
  }

  if (dispatchedAt === undefined) return "缺少已登记的出库发运运单";
  if (occurredAt < dispatchedAt) return "里程碑时间不能早于运单发出时间";

  if (input.eventType === "customer_signed") {
    if (input.orderStatus !== "ready_for_pickup") return "只有待领取订单可以登记客户签收";
    if (signedAt !== undefined) return "客户签收只能登记一次";
    return undefined;
  }

  if (signedAt === undefined) return "缺少已核实的客户签收时间，不能登记交寄或仓库验收";
  if (occurredAt < signedAt) return "后续里程碑时间不能早于客户签收时间";

  if (input.eventType === "customer_handoff") {
    if (input.orderStatus !== "renting") return "只有租赁中的订单可以登记客户交寄";
    if (handoffAt !== undefined) return "客户交寄只能登记一次";
    // 与计租、仓库验收和结算共用同一时间窗，避免留下永远无法确认止租的交寄事件。
    if (!carrierBillableWindow({ signedAt: new Date(signedAt), handoffAt: input.occurredAt }))
      return "客户退回揽收时间必须晚于签收时间";
    return undefined;
  }

  if (handoffAt === undefined) return "缺少已核实的客户交寄与揽收凭证";
  if (input.orderStatus !== "renting") return "仓库验收只能发生在订单实物归还前";
  if (occurredAt < handoffAt) return "仓库验收时间不能早于客户交寄时间";
  if (receivedAt !== undefined) return "仓库验收只能登记一次";
  return undefined;
}

/** 客户交寄后承运时延不计租；仍未签收前也不开始计租。 */
export function carrierBillableWindow(input: {
  signedAt: string | Date;
  handoffAt: string | Date;
}): { startAt: string; endAt: string } | undefined {
  const startMs = timestamp(input.signedAt);
  const endMs = timestamp(input.handoffAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  return { startAt: new Date(startMs).toISOString(), endAt: new Date(endMs).toISOString() };
}
