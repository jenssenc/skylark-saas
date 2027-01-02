/** 本人订单的预约与承运进度。只读原更正、交接和计租凭据，不对外查件或释放库存。 */
import { NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { assetProfileId } from "./asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";
import { readDispatchAppointments } from "./postgres-dispatch-appointments";
import { readDispatchCarrierEvidence } from "./postgres-dispatch-source";
import { carrierHandoverMatchesOrder, shipmentBillingStage } from "./carrier-shipment";
import { RENTAL_CARRIER_SHIPMENT_EVENT_TYPES, type RentalCarrierShipmentEventType } from "./contracts";
import type { DispatchTx } from "./transport-dispatch-access";
import type { DispatchPersonalAppointment, DispatchPersonalCarrier } from "./transport-dispatch";

/** 调用方已在同一事务锁定本人原单。客户交寄即止租，回仓验收须有后续独立原件。 */
export async function personalCarrierProgress(tx: DispatchTx, scope: { tenantId: string; workspaceId: string },
  order: { id: string; status: string; actualRentalStartAt: Date | null; carrierRentalDueAt: Date | null }): Promise<DispatchPersonalCarrier> {
  const events = await tx.rentalCarrierShipmentEvent.findMany({
    where: { tenantId: scope.tenantId, workspaceId: scope.workspaceId, orderId: order.id },
    orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }], take: RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length + 1,
    select: { id: true, orderId: true, type: true, occurredAt: true, evidenceFileAssetIds: true, trackingNumber: true, carrierName: true }
  });
  const pending: DispatchPersonalCarrier = { billingStage: "unverified", dispatchedAt: null, signedAt: null,
    dueAt: null, handedOffAt: null, warehouseReceivedAt: null };
  const renting = order.status === "RENTING" || order.status === "RETURN_INSPECTION";
  const received = order.status === "SETTLING" || order.status === "COMPLETED";
  if (!events.length) return !renting && !received && !order.actualRentalStartAt && !order.carrierRentalDueAt
    ? { ...pending, billingStage: "not_recorded" } : pending;
  // 多出一条就无法证明各阶段唯一，不拿截断的事件作完整时序。
  if (events.length > RENTAL_CARRIER_SHIPMENT_EVENT_TYPES.length) return pending;
  const { confirmed, rows, actualStart } = await readDispatchCarrierEvidence(tx, scope, order.id, events, order.actualRentalStartAt, Date.now());
  const at = (type: RentalCarrierShipmentEventType) => confirmed.find(row => row.type === type)?.occurredAt.toISOString() ?? null;
  const signedAt = at("customer_signed"), handedOffAt = at("customer_handoff");
  const warehouseReceivedAt = received ? at("warehouse_received") : null;
  const dueAt = signedAt && order.carrierRentalDueAt && order.carrierRentalDueAt.getTime() > Date.parse(signedAt)
    ? order.carrierRentalDueAt.toISOString() : null;
  const stage = confirmed.length === rows.length ? shipmentBillingStage(rows, actualStart) : undefined;
  const consistent = carrierHandoverMatchesOrder(order, !!at("warehouse_received"));
  return { billingStage: stage && consistent ? stage : "unverified", dispatchedAt: at("outbound_dispatched"),
    signedAt, dueAt, handedOffAt, warehouseReceivedAt };
}

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const deliveryWindow = z.object({ occurrenceId: z.string().min(1), serviceId: assetProfileId,
  serviceName: z.string().min(1), serviceLocationId: assetProfileId, quantity: z.number().int().positive().safe(),
  scheduledStartAt: instant, scheduledEndAt: instant, appointmentChangeId: assetProfileId.optional() })
  .refine(row => Date.parse(row.scheduledStartAt) < Date.parse(row.scheduledEndAt));
const serviceIdentities = z.array(z.object({ serviceType: z.string().min(1) }).passthrough());

function windows(value: unknown) {
  const rows = serviceIdentities.safeParse(value).data;
  if (!rows) return;
  const result: z.infer<typeof deliveryWindow>[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.serviceType !== "delivery") continue;
    const parsed = deliveryWindow.safeParse(row).data;
    if (!parsed || seen.has(parsed.occurrenceId)) return;
    seen.add(parsed.occurrenceId);
    result.push(parsed);
  }
  return result;
}

function arrangement(rows: NonNullable<ReturnType<typeof windows>>) {
  return rows.map(row => [row.occurrenceId, row.serviceId, row.quantity, row.serviceLocationId,
    Date.parse(row.scheduledStartAt), Date.parse(row.scheduledEndAt), row.appointmentChangeId ?? null]);
}

/** 调用方已锁住同一订单，并核当前本人会话、订单归属与权益；原件号不会扩大读取范围。 */
export async function personalDispatchAppointment(tx: DispatchTx, scope: { tenantId: string; workspaceId: string },
  order: { id: string; fulfillmentMode: string; serviceSnapshots: unknown; deliveryAddressSnapshot: unknown },
  changeId?: string): Promise<DispatchPersonalAppointment | undefined> {
  if (!["delivery", "onsite_delivery"].includes(order.fulfillmentMode)) {
    if (changeId) throw new NotFoundException("本原单未找到可核的配送预约更正");
    return;
  }
  const selection = changeId ? "original" : "current";
  const history = (await readDispatchAppointments(tx, scope, [order.id])).get(order.id);
  const latest = history?.at(-1);
  const original = changeId ? history?.find(row => row.id === changeId) : latest;
  const reference = { changeId: original?.id ?? changeId ?? null,
    changedAt: original ? new Date(original.effectiveAt).toISOString() : null,
    addressChanged: original ? requestFingerprint(original.before.deliveryAddressSnapshot)
      !== requestFingerprint(original.after.deliveryAddressSnapshot) : null };
  const pending = (): DispatchPersonalAppointment => ({
    ...reference, state: "unverified", selection, windows: [],
    reasons: [original ? "配送预约依据待核，已核生效更正保留原更正号与生效时间"
      : "原配送预约或生效更正收据待核，请沿原订单和已持有的更正号查询"]
  });
  if (history === null) return pending();
  if (changeId && !original) throw new NotFoundException("本原单未找到可核的配送预约更正");
  const snapshot = original?.after;
  const promised = windows(snapshot?.serviceSnapshots ?? order.serviceSnapshots ?? []);
  if (!promised) return pending();
  if (selection === "current" && latest) {
    const current = windows(order.serviceSnapshots ?? []);
    if (!current || requestFingerprint(arrangement(current)) !== requestFingerprint(arrangement(promised))
      || requestFingerprint(order.deliveryAddressSnapshot ?? null) !== requestFingerprint(latest.after.deliveryAddressSnapshot))
      return pending();
  }
  // 无原更正却携带更正标识的旧快照，不能用当前字段补出已生效历史。
  if (!original && promised.some(row => row.appointmentChangeId)) return pending();
  const result: DispatchPersonalAppointment = {
    ...reference, state: "available", selection,
    ...(snapshot?.collectionAt !== undefined && { collectionAt: snapshot.collectionAt }),
    windows: promised.map(row => ({ occurrenceId: row.occurrenceId, serviceId: row.serviceId, name: row.serviceName,
      quantity: row.quantity, scheduledStartAt: row.scheduledStartAt, scheduledEndAt: row.scheduledEndAt })),
    reasons: []
  };
  if (!result.windows.length) result.reasons.push(result.collectionAt
    ? "回收时点沿本次已生效更正确认，实际排车进度另行核对"
    : "原单未单列配送服务预约窗，实际配送安排沿原调度进度核对");
  if (selection === "original") result.reasons.push("此为原更正生效时的预约，当前安排请读取本人订单最新进度");
  return result;
}
