/** 未交付数量件和耗材沿原运输异常核实损失份额，数量件损坏沿原维修隔离；客户预占保留到原订单处理。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import type { RentalCoreFactContacts, RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalStockDisposition } from "./contracts";
import { peakReservedQuantity } from "./occupancy";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";
import { dispatchCommand, type DispatchIncident, type DispatchIntake } from "./transport-dispatch";

export function dispatchStockSource(incident: DispatchIncident) {
  return `dispatch:${incident.routeId}:${incident.expectedRevision + 1}`;
}

export function dispatchStockKey(tenantId: string, workspaceId: string, source: string, allocationId: string) {
  return `dispatch-stock:${requestFingerprint([tenantId, workspaceId, source, allocationId])}`;
}

export interface DispatchStockDispositionInput {
  tenantId: string;
  workspaceId: string;
  locationId: string;
  incident: DispatchIncident;
  intake: DispatchIntake;
  parts: Array<NonNullable<DispatchIntake["stockDispositions"]>[number] & {
    orderId: string; orderLineId: string; itemGroupId: string; reservationId: string; sourceQuantity: number;
  }>;
}

type Quarantine<Tx> = (tx: Tx, disposition: RentalStockDisposition, orderNo: string, key: string,
  recordedAt: Date, reservedQuantity: number) => Promise<void>;

/** 沿调用方原订单锁核对并锁库存，返回的写入在全部运输校验通过后与路线、原收据同事务执行。 */
export async function prepareDispatchStockDispositions<Tx extends RentalCoreFactTransaction>(tx: Tx,
  contacts: RentalCoreFactContacts<Tx>, input: DispatchStockDispositionInput,
  orderWhere: Prisma.RentalOrderWhereInput, readReservations: (at: Date) => Promise<{ itemGroupId: string; locationId: string;
    startAt: string; endAt: string; quantity: number }[]>, quarantine: Quarantine<Tx>) {
  const { tenantId, workspaceId, locationId, incident, intake, parts } = input;
  const identity = structuredClone(getRentalHumanRequestIdentity());
  const locations = structuredClone(contacts.getRequestLocationIds());
  const current = () => {
    if (!identity?.userId || identity.isSaasAdmin || identity.tenantId !== tenantId || identity.workspaceId !== workspaceId
      || !["operator", "staff"].includes(identity.audience ?? "")
      || !identity.permissions?.some(code => code === "*" || code === "rental-core:asset:manage")
      || contacts.getRequestUserId() !== identity.userId || contacts.getRequestWorkspaceId() !== workspaceId
      || locations && !locations.includes(locationId) || !isDeepStrictEqual(identity, getRentalHumanRequestIdentity())
      || !isDeepStrictEqual(locations, contacts.getRequestLocationIds()))
      throw new ForbiddenException("运输数量处置须有当前库存管理权及原订单、地点范围");
  };
  current();
  if (await contacts.resolveWorkspaceId(tx, tenantId) !== workspaceId || !parts.length || parts.length > 1000
    || intake.routeId !== incident.routeId || intake.action !== "receive_return"
    || !Number.isFinite(Date.parse(intake.occurredAt)) || Date.parse(incident.occurredAt) > Date.parse(intake.occurredAt)
    || !isDeepStrictEqual(intake.stockDispositions, parts.map(({ allocationId, quantity, action, reference }) =>
      ({ allocationId, quantity, action, reference })))) throw new ConflictException("运输数量处置与本次原接收不符");
  const [original] = await tx.$queryRaw<Array<{ body: unknown; digest: string; locationId: string }>>(sql`
    SELECT body,digest,"locationId" FROM rental_dispatch_routes
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "routeId"=${incident.routeId}
      AND revision=${incident.expectedRevision + 1} FOR SHARE`);
  const body = original?.body as { command?: unknown } | undefined;
  const command = dispatchCommand.safeParse(body?.command).data;
  if (!original || original.locationId !== locationId || command?.action !== "incident"
    || !isDeepStrictEqual(command, incident) || requestFingerprint([tenantId, workspaceId, original.body]) !== original.digest)
    throw new ConflictException("运输数量处置缺少同一异常修订的原件");
  const affected = new Map(incident.affected?.map(row => [row.allocationId, row.quantity]));
  if (affected.size !== incident.affected?.length || new Set(parts.map(part => part.allocationId)).size !== parts.length)
    throw new ConflictException("异常原分配重复或缺失");
  const orderIds = [...new Set(parts.map(part => part.orderId))];
  const allocationIds = parts.map(part => part.allocationId);
  const reservationIds = [...new Set(parts.map(part => part.reservationId))];
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: orderIds }, AND: [orderWhere] },
    select: { id: true, orderNo: true, status: true, fulfillmentLocationId: true, allocations: { where: { id: { in: allocationIds } }, select: {
      id: true, orderLineId: true, itemGroupId: true, assetId: true, quantity: true, status: true } },
      reservations: { where: { tenantId, workspaceId, id: { in: reservationIds } }, select: { id: true, orderLineId: true, itemGroupId: true,
        locationId: true, quantity: true, releasedQuantity: true, status: true } } } });
  if (orders.length !== orderIds.length) throw new ForbiddenException("当前范围未找到异常原订单");
  const byOrder = new Map(orders.map(order => [order.id, order]));
  const groupIds = [...new Set(parts.map(part => part.itemGroupId))].sort();
  const groups = await tx.rentalItemGroup.findMany({ where: { tenantId, workspaceId, id: { in: groupIds },
    inventoryMode: { in: ["QUANTITY", "CONSUMABLE"] } }, select: { id: true, inventoryMode: true } });
  if (groups.length !== groupIds.length) throw new ConflictException("运输数量处置须关联原数量库存或未领取耗材");
  const inventoryModes = new Map(groups.map(group => [group.id, group.inventoryMode]));
  const rows = await tx.$queryRaw<Array<{ id: string; itemGroupId: string; onHandQuantity: number; maintenanceQuantity: number }>>(sql`
    SELECT id,"itemGroupId","onHandQuantity","maintenanceQuantity" FROM rental_stock_balances
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "locationId"=${locationId}
      AND "itemGroupId" IN (${join(groupIds)}) ORDER BY "itemGroupId" FOR UPDATE`);
  const balances = new Map(rows.map(row => [row.itemGroupId, row]));
  const source = dispatchStockSource(incident);
  const existing = await tx.rentalStockLedgerEntry.findFirst({ where: { tenantId, workspaceId, locationId,
    itemGroupId: { in: groupIds }, OR: [{ sourceDocumentNo: source }, { batchNo: source }] }, select: { id: true } });
  const disposition = await tx.rentalStockDisposition.findFirst({ where: { tenantId, workspaceId, locationId,
    itemGroupId: { in: groupIds }, returnBatchKey: source }, select: { id: true } });
  if (existing || disposition) throw new ConflictException("本次异常已有原库存处置，请沿原件核对，不能另行重复减量或隔离");
  const allocations = new Map(orders.flatMap(order => order.allocations.map(row => [row.id, { ...row, orderId: order.id }] as const)));
  const byReservation = new Map(orders.flatMap(order => order.reservations.map(row => [row.id, { ...row, orderId: order.id }] as const)));
  const quantities = new Map<string, number>(), held = new Map<string, number>();
  for (const part of parts) {
    const order = byOrder.get(part.orderId)!, allocation = allocations.get(part.allocationId);
    const reservation = byReservation.get(part.reservationId);
    if (!Number.isSafeInteger(part.quantity) || part.quantity < 1 || affected.get(part.allocationId) !== part.quantity
      || part.action === "repair" && incident.kind !== "damage"
      || part.action === "loss" && !["lost", "missing"].includes(incident.kind)
      || !["loss", "repair"].includes(part.action) || typeof part.reference !== "string" || !part.reference.trim() || part.reference.length > 191
      || order.status !== "READY_FOR_PICKUP" || order.fulfillmentLocationId !== locationId
      || !allocation || allocation.orderId !== order.id || allocation.assetId !== null || !["locked", "allocated"].includes(allocation.status)
      || allocation.orderLineId !== part.orderLineId || allocation.itemGroupId !== part.itemGroupId
      || allocation.quantity !== part.sourceQuantity || part.quantity > allocation.quantity
      || !reservation || reservation.orderId !== order.id || reservation.status !== "CONFIRMED" || reservation.locationId !== locationId
      || reservation.itemGroupId !== part.itemGroupId || reservation.orderLineId !== part.orderLineId)
      throw new ConflictException("运输异常处置的原分配、地点、实际份额或处置方式不符");
    if (part.action === "repair" && inventoryModes.get(part.itemGroupId) !== "QUANTITY")
      throw new ConflictException("一次性耗材不能进入维修隔离，请核对原库存处置");
    quantities.set(part.itemGroupId, (quantities.get(part.itemGroupId) ?? 0) + part.quantity);
    held.set(part.reservationId, (held.get(part.reservationId) ?? 0) + part.quantity);
    if (held.get(part.reservationId)! > reservation.quantity - reservation.releasedQuantity)
      throw new ConflictException("运输异常处置超过原有效预占份额");
  }
  for (const [id, quantity] of quantities) {
    const balance = balances.get(id);
    if (!balance || !Number.isSafeInteger(quantity) || !Number.isSafeInteger(balance.onHandQuantity)
      || !Number.isSafeInteger(balance.maintenanceQuantity) || balance.maintenanceQuantity < 0
      || balance.onHandQuantity - balance.maintenanceQuantity < quantity)
      throw new ConflictException("原在手量不足或异常份额已被其他隔离占用，请先核对原库存");
  }
  const [{ at: now }] = await tx.$queryRaw<{ at: Date }[]>(sql`SELECT clock_timestamp()::timestamptz(3) AS at`);
  // 先取得原库存锁，再以同一数据库时点核有效预占及入账，避免节点时钟差使到期或逾期判断分叉。
  const reservations = await readReservations(now);
  const reservationsByGroup = new Map(groupIds.map(id => [id, [] as typeof reservations]));
  for (const row of reservations) {
    if (row.locationId === locationId) reservationsByGroup.get(row.itemGroupId)?.push(row);
  }
  // 同池多份原分配共用本次锁内的预占峰值，维修回调也不再逐件扫描全部预占。
  const reserved = new Map([...reservationsByGroup].map(([id, rows]) =>
    [id, peakReservedQuantity(rows, now.toISOString(), "9999-12-31T00:00:00.000Z")]));
  const ordered = [...parts].sort((left, right) => left.itemGroupId.localeCompare(right.itemGroupId)
    || left.orderId.localeCompare(right.orderId) || left.allocationId.localeCompare(right.allocationId));
  const sourceFingerprint = requestFingerprint([incident, intake]);
  current();
  return async () => {
    current();
    const recordedAt = now;
    for (const part of ordered) {
      const balance = balances.get(part.itemGroupId)!, order = byOrder.get(part.orderId)!;
      const key = dispatchStockKey(tenantId, workspaceId, source, part.allocationId);
      if (part.action === "repair") {
        const disposition: RentalStockDisposition = { id: randomUUID(), tenantId, workspaceId, orderId: order.id,
          returnBatchKey: source, dedupeKey: key, itemGroupId: part.itemGroupId, locationId, quantity: part.quantity,
          receivedAt: intake.occurredAt, bufferUntil: intake.occurredAt, status: "blocked", blockReason: intake.reason,
          restoredQuantity: 0, createdAt: recordedAt.toISOString(), updatedAt: recordedAt.toISOString() };
        await quarantine(tx, disposition, order.orderNo, key, recordedAt, reserved.get(part.itemGroupId)!);
        balance.maintenanceQuantity += part.quantity;
        continue;
      }
      const onHandAfter = balance.onHandQuantity - part.quantity;
      if (onHandAfter < balance.maintenanceQuantity) throw new ConflictException("运输损失不能扣除其他原维修隔离份额");
      // 真实损失保留原预占冲突供原订单处理，仍严格保护同池其他维修隔离份额。
      const changed = await tx.rentalStockBalance.updateMany({ where: { tenantId, workspaceId, id: balance.id,
        onHandQuantity: balance.onHandQuantity, maintenanceQuantity: balance.maintenanceQuantity }, data: { onHandQuantity: onHandAfter } });
      if (changed.count !== 1) throw new ConflictException("原库存余额已变化，运输损失不能提交");
      await tx.rentalStockLedgerEntry.create({ data: { id: randomUUID(), tenantId, workspaceId, operationId: intake.operationId,
        entryKind: "single", operationType: "scrap", itemGroupId: part.itemGroupId, locationId,
        quantityDelta: -part.quantity, onHandBefore: balance.onHandQuantity, onHandAfter, maintenanceDelta: 0,
        maintenanceQuantity: balance.maintenanceQuantity, reservedQuantity: reserved.get(part.itemGroupId)!,
        reason: intake.reason, batchNo: key, sourceDocumentNo: source, sourceOrderId: order.id,
        idempotencyKey: key, requestFingerprint: requestFingerprint([sourceFingerprint, part]),
        operator: identity!.userId!, createdAt: recordedAt } });
      balance.onHandQuantity = onHandAfter;
    }
    current();
  };
}
