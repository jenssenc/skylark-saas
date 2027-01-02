/** 在已授权原事务核投保标的和风险。版本覆盖订单、预占、分配、检查及原套装依据，历史份额保留原身份。 */
import { ConflictException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { insuranceHash, insuranceSubject, insuranceTime } from "./rental-insurance";
import { insuranceLineQuantities } from "./rental-insurance-quantities";
import { insuranceAllocationOrigin, insuranceAllocationOrigins } from "./rental-insurance-subject-origins";
import { readInsuranceAllocationReturns } from "./postgres-rental-insurance-returns";
import { inventoryBasisGroups } from "./quote-inventory-basis";
import type { RentalQuoteInventoryBasis } from "./contracts";
import type { InsuranceOrderSource, InsuranceScope } from "./rental-insurance-ports";
import { requestFingerprint as hash } from "./postgres-idempotency";

export const insuranceOrderSource = z.object({ tenantId: id, workspaceId: id, orderId: id, orderNo: z.string().min(1),
  orderVersion: insuranceTime, sourceVersion: insuranceHash, currency: z.string().min(1), categoryCode: z.string().min(1),
  customerId: id, customerType: z.string().min(1), locationIds: z.array(id).min(1), startAt: insuranceTime, endAt: insuranceTime,
  status: z.string().min(1), subjects: z.array(insuranceSubject).max(2000),
  allocationOrigins: z.array(insuranceAllocationOrigin).max(2000).optional(),
  subjectStates: z.array(z.object({ kind: z.enum(["allocation", "order_line"]), id, status: z.string(),
    activeQuantity: z.number().int().nonnegative().optional() }).strict()).max(2000),
  incidents: z.array(z.object({ inspectionId: id, exceptionIndex: z.number().int().nonnegative(),
    allocationId: id.nullable(), incidentAt: insuranceTime.nullable(), discoveredAt: insuranceTime }).strict()).max(2000) }).strict();

/** 调用身份只用于授权和操作收据。不能使同一份订单或保单随当前读取人改变，也不能外发经办人的内部标识。 */
export function insuranceScope({ tenantId, workspaceId, orderId }: InsuranceScope): InsuranceScope {
  return { tenantId, workspaceId, orderId };
}

export async function readInsuranceOrderSource(tx: Prisma.TransactionClient, actor: InsuranceScope): Promise<InsuranceOrderSource> {
  const scope = insuranceScope(actor);
  const { tenantId, workspaceId, orderId } = scope;
  const order = await tx.rentalOrder.findFirst({ where: { tenantId, workspaceId, id: orderId },
    select: { orderNo: true, currency: true, categoryCode: true, customerId: true, customerType: true, startAt: true, endAt: true,
      effectiveEndAt: true, carrierRentalDueAt: true, actualRentalStartAt: true, fulfillmentMode: true,
      fulfillmentLocationId: true, returnLocationId: true, status: true,
      updatedAt: true, serviceSnapshots: true, membershipSnapshot: true, quoteId: true } });
  if (!order) throw new NotFoundException("原保险订单不在当前范围");
  const owner = { tenantId: true, workspaceId: true } as const;
  const local = (row: Pick<InsuranceScope, "tenantId" | "workspaceId">) => row.tenantId === tenantId && row.workspaceId === workspaceId;
  const lines = await tx.rentalOrderLine.findMany({ where: { orderId, order: { tenantId, workspaceId } }, orderBy: { id: "asc" }, take: 2001,
    select: { id: true, itemGroupId: true, inventoryMode: true, quantity: true, cancelledQuantity: true, itemGroup: { select: owner } } });
  const allocations = await tx.rentalAllocation.findMany({ where: { orderId, order: { tenantId, workspaceId } }, orderBy: { id: "asc" }, take: 2001,
    select: { id: true, orderLineId: true, itemGroupId: true, assetId: true, quantity: true, status: true, metadata: true,
      itemGroup: { select: owner }, asset: { select: { ...owner, itemGroupId: true } } } });
  const reservations = await tx.rentalReservation.findMany({ where: { tenantId, workspaceId, orderId }, orderBy: { id: "asc" }, take: 2001,
    select: { id: true, orderLineId: true, itemGroupId: true, locationId: true, quantity: true, releasedQuantity: true, status: true, updatedAt: true } });
  const inspections = await tx.$queryRaw<Array<{ id: string; revision: number; createdAt: Date; exceptions: unknown }>>(sql`
    SELECT id,revision,"createdAt",CASE WHEN jsonb_typeof(exceptions)='array' THEN CASE WHEN jsonb_array_length(exceptions)<=50
      THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('allocationId',e.value->'allocationId','incidentAt',e.value->'incidentAt') ORDER BY e.ordinality)
        FROM jsonb_array_elements(exceptions) WITH ORDINALITY e(value,ordinality)), '[]'::jsonb) END END AS exceptions
    FROM rental_inspection_records WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
    ORDER BY "createdAt",id LIMIT 501`);
  if (lines.length + allocations.length > 2000 || reservations.length > 2000 || inspections.length > 500 || !order.customerId
    || lines.some(line => !local(line.itemGroup) || line.cancelledQuantity < 0 || line.cancelledQuantity > line.quantity))
    throw new ConflictException("原保险标的或主体依据缺失、超过核验范围");
  const byLine = new Map(lines.map(line => [line.id, line]));
  const subjects = lines.map(line => ({ kind: "order_line" as const, allocationId: null, orderLineId: line.id,
    itemGroupId: line.itemGroupId, assetId: null, quantity: line.quantity }));
  const assigned = allocations.map(allocation => {
    const line = byLine.get(allocation.orderLineId);
    // 换货可沿同一订单行产生不同型号的真实分配，冻结实际标的而非套回当前行型号。
    const itemGroupId = allocation.itemGroupId ?? allocation.asset?.itemGroupId;
    // 已归还实物后续可维护型号，历史标的沿明确保存的原分配型号及领取份额核验。
    const historicalGroup = allocation.status === "returned" && allocation.itemGroupId !== null;
    if (!line || !itemGroupId || allocation.itemGroup && !local(allocation.itemGroup)
      || allocation.assetId && (!allocation.asset || !local(allocation.asset) || allocation.quantity !== 1
        || !historicalGroup && allocation.asset.itemGroupId !== itemGroupId))
      throw new ConflictException("原投保分配与订单行不可核对");
    return { kind: "allocation" as const, allocationId: allocation.id, orderLineId: line.id,
      itemGroupId, assetId: allocation.assetId, quantity: allocation.quantity };
  });
  let groups: RentalQuoteInventoryBasis["groups"] | undefined;
  if (lines.some(line => line.inventoryMode === "BUNDLE") && ["RENTING", "RETURN_INSPECTION"].includes(order.status)) {
    const [quote] = await tx.$queryRaw<Array<{ basis: unknown; lines: unknown }>>(sql`SELECT "inventoryBasis" AS basis, request->'lines' AS lines
      FROM rental_quotes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${order.quoteId} AND "consumedOrderId"=${orderId}`);
    const original = z.array(z.object({ itemGroupId: id.optional(), quantity: z.number().int().positive().safe() })).min(1).max(100).safeParse(quote?.lines);
    if (original.success) {
      try { groups = inventoryBasisGroups(quote.basis, tenantId, workspaceId, original.data); }
      catch (error) { if (!(error instanceof ConflictException)) throw error; }
    }
  }
  const quantities = insuranceLineQuantities(order.status, lines, allocations.map((allocation, index) =>
    ({ ...allocation, itemGroupId: assigned[index].itemGroupId })), reservations, groups);
  const incidents: InsuranceOrderSource["incidents"] = [];
  for (const inspection of inspections) {
    if (!Array.isArray(inspection.exceptions) || inspection.exceptions.length > 50)
      throw new ConflictException("原检查异常依据不可核对");
    for (const [exceptionIndex, value] of inspection.exceptions.entries()) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConflictException("原检查异常格式不可核对");
      const entry = value as { allocationId?: unknown; incidentAt?: unknown };
      const allocationId = entry.allocationId == null ? null : id.parse(entry.allocationId);
      const incidentAt = entry.incidentAt == null ? null : insuranceTime.parse(entry.incidentAt);
      incidents.push({ inspectionId: inspection.id, exceptionIndex, allocationId, incidentAt,
        discoveredAt: inspection.createdAt.toISOString() });
    }
  }
  const returns = await readInsuranceAllocationReturns(tx, scope, order,
    insuranceAllocationOrigins(allocations.map((allocation, index) =>
      ({ subject: assigned[index], status: allocation.status, metadata: allocation.metadata }))),
    new Map(allocations.map(allocation => [allocation.id, allocation.status])));
  const origins = returns.origins;
  const version = hash([scope, { ...order, startAt: order.startAt.toISOString(), endAt: order.endAt.toISOString(),
    effectiveEndAt: order.effectiveEndAt?.toISOString(), carrierRentalDueAt: order.carrierRentalDueAt?.toISOString(),
    actualRentalStartAt: order.actualRentalStartAt?.toISOString(),
    updatedAt: order.updatedAt.toISOString() }, lines, allocations,
    reservations.map(hold => ({ ...hold, updatedAt: hold.updatedAt.toISOString() })), groups ?? null,
    inspections.map(item => ({ ...item, createdAt: item.createdAt.toISOString() })), origins, returns.version]);
  const result = insuranceOrderSource.safeParse({ ...scope, orderNo: order.orderNo, orderVersion: order.updatedAt.toISOString(),
    sourceVersion: version, currency: order.currency, categoryCode: order.categoryCode,
    customerId: order.customerId, customerType: order.customerType,
    locationIds: [...new Set([order.fulfillmentLocationId, order.returnLocationId].filter((value): value is string => !!value))],
    startAt: order.startAt.toISOString(), endAt: (order.carrierRentalDueAt ?? order.effectiveEndAt ?? order.endAt).toISOString(),
    status: order.status, subjects: [...subjects, ...assigned],
    allocationOrigins: origins,
    // 历史标的保留原份数供理赔和退保核验，新投保只允许仍有效的行份额。
    subjectStates: [...lines.map(line => ({ kind: "order_line", id: line.id, status: order.status,
      ...(quantities.get(line.id) !== undefined && { activeQuantity: quantities.get(line.id) }) })),
      ...allocations.map(allocation => ({ kind: "allocation", id: allocation.id, status: allocation.status }))], incidents });
  if (!result.success) throw new ConflictException("投保标的、事故或主体资料不完整，请核对原单");
  return result.data;
}
