/** 运输损失和维修隔离沿原异常、仓库接收和装载取证，分别按实际异常与实收时点解释原库存流水。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { StockTimeAdjustment } from "./asset-utilization-history";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { requestFingerprint } from "./postgres-idempotency";
import { dispatchStockKey, dispatchStockSource } from "./postgres-dispatch-stock-disposition";
import { dispatchCommand, type DispatchManifestItem, type DispatchPreview } from "./transport-dispatch";

type Entry = Prisma.RentalStockLedgerEntryGetPayload<{}> & {
  dispositionId: string | null; dispositionKey: string | null; dispositionQuantity: number | null;
  receivedAt: Date | null; bufferUntil: Date | null; dispositionCreatedAt: Date | null; restoredQuantity: number | null;
};
type Evidence = { source: string; operationId: string; operator: string;
  reception: unknown; receptionDigest: string | null; incident: unknown; incidentDigest: string | null;
  plan: unknown; planDigest: string | null; departure: unknown; departureDigest: string | null };
type Body = Record<string, unknown> & { preview?: DispatchPreview };
function body(value: unknown): Body | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Body : undefined;
}

function readProof(evidence: Evidence, tenantId: string, workspaceId: string) {
  const reception = body(evidence.reception), incident = body(evidence.incident), plan = body(evidence.plan);
  const departure = body(evidence.departure);
  const intake = dispatchCommand.safeParse(reception?.command).data;
  const reported = dispatchCommand.safeParse(incident?.command).data;
  const assignment = dispatchCommand.safeParse(plan?.command).data;
  const dispatched = dispatchCommand.safeParse(departure?.command).data;
  if (!reception || !incident || !plan || !departure || dispatched?.action !== "depart"
    || intake?.action !== "receive_return" || reported?.action !== "incident"
    || assignment?.action !== "assign" || !["damage", "missing", "lost"].includes(reported.kind) || !intake.stockDispositions
    || requestFingerprint([tenantId, workspaceId, reception]) !== evidence.receptionDigest
    || requestFingerprint([tenantId, workspaceId, incident]) !== evidence.incidentDigest
    || requestFingerprint([tenantId, workspaceId, plan]) !== evidence.planDigest
    || requestFingerprint([tenantId, workspaceId, departure]) !== evidence.departureDigest
    || reception.routeId !== intake.routeId || incident.routeId !== reported.routeId || intake.routeId !== reported.routeId
    || assignment.plan.routeId !== intake.routeId || reception.planRevision !== plan.revision || incident.planRevision !== plan.revision
    || plan.revision !== assignment.expectedRevision + 1
    || departure.routeId !== intake.routeId || dispatched.routeId !== intake.routeId || departure.planRevision !== plan.revision
    || departure.revision !== dispatched.expectedRevision + 1 || departure.operationId !== dispatched.operationId
    || departure.occurredAt !== dispatched.occurredAt || departure.state !== "en_route"
    || !(assignment.expectedRevision < dispatched.expectedRevision && dispatched.expectedRevision < reported.expectedRevision
      && reported.expectedRevision < intake.expectedRevision)
    || reception.revision !== intake.expectedRevision + 1 || incident.revision !== reported.expectedRevision + 1
    || reception.returnIncidentRevision !== incident.revision || reception.recordedBy !== evidence.operator
    || reception.operationId !== intake.operationId || evidence.operationId !== intake.operationId
    || reception.occurredAt !== intake.occurredAt || incident.occurredAt !== reported.occurredAt
    || !["cancelled", "completed"].includes(String(reception.state))
    || typeof reception.recordedAt !== "string" || !Number.isFinite(Date.parse(reception.recordedAt))
    || Date.parse(intake.occurredAt) > Date.parse(reception.recordedAt)
    || Date.parse(dispatched.occurredAt) > Date.parse(reported.occurredAt)
    || Date.parse(reported.occurredAt) > Date.parse(intake.occurredAt)) return;
  const source = dispatchStockSource(reported);
  if (evidence.source !== source) return;
  const manifest = plan.preview?.manifest;
  if (plan.preview?.planHash !== assignment.planHash || !Array.isArray(manifest) || manifest.length !== assignment.plan.stops.length)
    return;
  const items = new Map<string, DispatchManifestItem & { orderId: string }>();
  for (const [index, stop] of assignment.plan.stops.entries()) {
    const loaded = manifest[index];
    if (stop.source.orderId !== loaded?.orderId || !Array.isArray(loaded.items)) return;
    if (stop.source.direction !== "outbound") continue;
    for (const item of loaded.items) {
      if (!item || items.has(item.allocationId)) return;
      items.set(item.allocationId, { ...item, orderId: loaded.orderId });
    }
  }
  const parts = new Map(intake.stockDispositions.map(part =>
    [dispatchStockKey(tenantId, workspaceId, source, part.allocationId), part]));
  const loaded = new Map(dispatched.loaded.map(item => [item.allocationId, item.quantity]));
  const affected = new Map(reported.affected?.map(item => [item.allocationId, item.quantity]));
  const received = new Map(intake.goods.map(item => [item.allocationId, item.quantity]));
  if (parts.size !== intake.stockDispositions.length || affected.size !== reported.affected?.length || received.size !== intake.goods.length
    || loaded.size !== dispatched.loaded.length || loaded.size !== items.size
    || [...items.values()].some(item => loaded.get(item.allocationId) !== item.quantity))
    return;
  return { assignment, intake, reported, source, items, parts, affected, received };
}

function verifiedQuarantine(entry: Entry, proof: NonNullable<ReturnType<typeof readProof>>, orderNo: string) {
  if (proof.reported.kind !== "damage" || entry.sourceDocumentNo !== orderNo || proof.assignment.plan.locationId !== entry.locationId
    || entry.batchNo !== proof.source || !entry.receivedAt || !entry.bufferUntil || !entry.dispositionCreatedAt
    || entry.receivedAt > entry.bufferUntil || entry.receivedAt.getTime() !== Date.parse(proof.intake.occurredAt)
    || entry.dispositionCreatedAt.getTime() !== entry.createdAt.getTime() || entry.receivedAt > entry.createdAt
    || entry.entryKind !== "single" || entry.operationType !== "maintenance_quarantine" || entry.quantityDelta !== 0
    || entry.onHandBefore !== entry.onHandAfter || entry.maintenanceDelta !== entry.dispositionQuantity
    || entry.maintenanceDelta <= 0 || entry.maintenanceQuantity > entry.onHandAfter || entry.maintenanceQuantity < entry.maintenanceDelta
    || entry.restoredQuantity === null || entry.restoredQuantity < 0 || entry.restoredQuantity > entry.maintenanceDelta
    || entry.sourceInspectionId !== null || !entry.dispositionId || entry.dispositionKey !== entry.idempotencyKey) return false;
  const part = proof.parts.get(entry.idempotencyKey), item = part && proof.items.get(part.allocationId);
  return !!part && part.action === "repair" && part.quantity === entry.maintenanceDelta
    && proof.affected.get(part.allocationId) === part.quantity && (proof.received.get(part.allocationId) ?? 0) >= part.quantity
    && !!item && item.orderId === entry.sourceOrderId && item.assetId === null && item.itemGroupId === entry.itemGroupId
    && Number.isSafeInteger(item.quantity) && item.quantity >= part.quantity
    && Number.isSafeInteger(item.sourceQuantity) && item.sourceQuantity >= item.quantity;
}

function verifiedLoss(entry: Entry, proof: NonNullable<ReturnType<typeof readProof>>) {
  const part = proof.parts.get(entry.idempotencyKey), item = part && proof.items.get(part.allocationId);
  return ["missing", "lost"].includes(proof.reported.kind) && !!part && part.action === "loss"
    && entry.sourceDocumentNo === proof.source && entry.batchNo === entry.idempotencyKey
    && entry.entryKind === "single" && entry.quantityDelta === -part.quantity && entry.maintenanceDelta === 0
    && entry.onHandAfter >= entry.maintenanceQuantity && entry.maintenanceQuantity >= 0
    && entry.onHandAfter - entry.onHandBefore === entry.quantityDelta
    && entry.sourceInspectionId === null && entry.sourceDispositionId === null
    && Date.parse(proof.intake.occurredAt) <= entry.createdAt.getTime()
    && proof.assignment.plan.locationId === entry.locationId && proof.affected.get(part.allocationId) === part.quantity
    && !!item && item.orderId === entry.sourceOrderId && item.assetId === null && item.itemGroupId === entry.itemGroupId
    && Number.isSafeInteger(item.quantity) && item.quantity >= part.quantity
    && Number.isSafeInteger(item.sourceQuantity) && item.sourceQuantity >= item.quantity
    && (proof.received.get(part.allocationId) ?? 0) === item.quantity - part.quantity;
}

/** 只取本次已选流水，关联固定路线修订；原订单权限沿同一利用率观察逐次核对。 */
export async function readDispatchStockTimings(tx: Tx, scope: UtilizationSourceScope, ids: string[]): Promise<StockTimeAdjustment[]> {
  if (!ids.length) return [];
  const { tenantId, workspaceId } = scope;
  const entries = await tx.$queryRaw<Entry[]>(sql`
    SELECT l.*,d.id AS "dispositionId",d."dedupeKey" AS "dispositionKey",d.quantity AS "dispositionQuantity",
      d."receivedAt",d."bufferUntil",d."createdAt" AS "dispositionCreatedAt",d."restoredQuantity"
    FROM rental_stock_ledger_entries l LEFT JOIN rental_stock_dispositions d ON d.id=l."sourceDispositionId"
      AND d."tenantId"=l."tenantId" AND d."workspaceId"=l."workspaceId" AND d."orderId"=l."sourceOrderId"
      AND d."itemGroupId"=l."itemGroupId" AND d."locationId"=l."locationId" AND d."assetId" IS NULL
      AND d."inspectionId" IS NULL AND d."returnBatchKey"=l."batchNo"
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId} AND l.id IN (${join(ids)})
      AND l."operationType" IN ('maintenance_quarantine','scrap') AND starts_with(l."idempotencyKey",'dispatch-stock:')`);
  const orderIds = [...new Set(entries.flatMap(entry => entry.sourceOrderId ? [entry.sourceOrderId] : []))];
  const orders = orderIds.length ? await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: orderIds }, AND: [scope.orders] },
    select: { id: true, orderNo: true } }) : [];
  if (orders.length !== orderIds.length)
    throw new ForbiddenException("运输库存处置的原订单不在当前利用率读取范围");
  const byOrder = new Map(orders.map(order => [order.id, order.orderNo]));
  const key = (row: { source: string; operationId: string; operator: string }) => JSON.stringify([row.source, row.operationId, row.operator]);
  const sourceFor = (entry: Entry) => entry.operationType === "scrap" ? entry.sourceDocumentNo : entry.batchNo;
  const requested = new Map<string, { source: string; operationId: string; operator: string }>();
  for (const entry of entries) {
    const source = sourceFor(entry);
    if (source) {
      const original = { source, operationId: entry.operationId, operator: entry.operator };
      requested.set(key(original), original);
    }
  }
  const proofs = new Map<string, ReturnType<typeof readProof>>();
  const wanted = [...requested.values()];
  // 同一千件清单的固定原件只取一次，避免每条库存流水携带并解析一份完整路线。
  for (let offset = 0; offset < wanted.length; offset += 100) {
    const batch = wanted.slice(offset, offset + 100);
    const rows = await tx.$queryRaw<Evidence[]>(sql`
      SELECT w.*,r.body AS reception,r.digest AS "receptionDigest",i.body AS incident,i.digest AS "incidentDigest",
        p.body AS plan,p.digest AS "planDigest",e.body AS departure,e.digest AS "departureDigest"
      FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) w(source text,"operationId" text,operator text)
      LEFT JOIN rental_dispatch_routes r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."routeId"=split_part(w.source,':',2) AND r.body#>>'{recordedBy}'=w.operator
        AND r.body#>>'{command,operationId}'=w."operationId" AND r.body#>>'{command,action}'='receive_return'
      LEFT JOIN rental_dispatch_routes i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId" AND i."routeId"=r."routeId"
        AND i.revision::text=split_part(w.source,':',3) AND i."planRevision"=r."planRevision"
      LEFT JOIN rental_dispatch_routes p ON p."tenantId"=r."tenantId" AND p."workspaceId"=r."workspaceId" AND p."routeId"=r."routeId"
        AND p.revision=r."planRevision"
      LEFT JOIN rental_dispatch_routes e ON e."tenantId"=r."tenantId" AND e."workspaceId"=r."workspaceId" AND e."routeId"=r."routeId"
        AND e."planRevision"=r."planRevision" AND e.body#>>'{command,action}'='depart' LIMIT ${batch.length + 1}`);
    if (rows.length !== batch.length || new Set(rows.map(key)).size !== batch.length)
      throw new ConflictException("运输库存处置的原接收修订无法逐项核对");
    for (const row of rows) proofs.set(key(row), readProof(row, tenantId, workspaceId));
  }
  const byId = new Map<string, Entry[]>();
  for (const entry of entries) {
    const rows = byId.get(entry.id) ?? [];
    rows.push(entry);
    byId.set(entry.id, rows);
  }
  return [...byId.values()].map(rows => {
    const entry = rows[0];
    const source = sourceFor(entry);
    const proof = source ? proofs.get(key({ source, operationId: entry.operationId, operator: entry.operator })) : undefined;
    const orderNo = entry.sourceOrderId ? byOrder.get(entry.sourceOrderId) : undefined;
    const loss = entry.operationType === "scrap";
    let at = entry.receivedAt;
    if (loss) at = proof ? new Date(proof.reported.occurredAt) : null;
    return { id: entry.id, at,
      postedAt: entry.createdAt, quantityDelta: entry.quantityDelta, maintenanceDelta: entry.maintenanceDelta,
      verified: rows.length === 1 && !!proof && !!orderNo
        && (loss ? verifiedLoss(entry, proof) : verifiedQuarantine(entry, proof, orderNo)) };
  });
}
