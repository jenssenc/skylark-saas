/** 清洁分批与原工单、归还处置共用一条锁链。原幂等收据提供分次验收依据，恢复还要核对实际库存流水。 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { empty, join, sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { RentalCleaningProgress } from "./contracts";
import { requestFingerprint } from "./postgres-idempotency";
import { cleaningNamespace, cleaningOriginal, cleaningProgress, cleaningReleaseKey, cleaningSourceSchema,
  type CleaningOriginal, type CleaningRequest, type CleaningResult, type CleaningSource } from "./work-order-cleaning";

type Work = Prisma.RentalWorkOrderGetPayload<{}>;
type Disposition = Prisma.RentalStockDispositionGetPayload<{}>;
type Scope = { tenantId: string; workspaceId: string };
type WorkEvidence = Pick<Work, "id" | "tenantId" | "workspaceId" | "type" | "status" | "dispositionId" | "orderId"
  | "inspectionId" | "itemGroupId" | "locationId" | "assetId" | "quantity" | "reviewedAt">;
type DispositionEvidence = Pick<Disposition, "id" | "tenantId" | "workspaceId" | "status" | "orderId" | "inspectionId"
  | "itemGroupId" | "locationId" | "assetId" | "quantity" | "returnBatchKey" | "receivedAt" | "bufferUntil" | "restoredQuantity" | "restoredAt">;
type Origin = { work: Work; disposition: Disposition; source: CleaningSource };
const invalid = () => new ServiceUnavailableException("清洁工单、原处置、分批收据或库存流水不一致，请核对原记录");
const unavailable = () => new NotFoundException("数量清洁工单或归还处置不在当前授权范围");

function origin<W extends WorkEvidence, D extends DispositionEvidence>(work: W, disposition: D) {
  if (work.type !== "cleaning" || work.assetId || work.quantity <= 1 || disposition.assetId
    || work.dispositionId !== disposition.id || work.tenantId !== disposition.tenantId || work.workspaceId !== disposition.workspaceId
    || work.quantity !== disposition.quantity || work.orderId !== disposition.orderId || work.inspectionId !== disposition.inspectionId
    || work.locationId !== disposition.locationId || work.itemGroupId !== disposition.itemGroupId
    || disposition.bufferUntil < disposition.receivedAt) throw invalid();
  const source = { tenantId: work.tenantId, workspaceId: work.workspaceId, workOrderId: work.id, orderId: disposition.orderId,
    dispositionId: disposition.id, itemGroupId: work.itemGroupId, locationId: work.locationId, quantity: work.quantity,
    inspectionId: work.inspectionId, returnBatchKey: disposition.returnBatchKey, receivedAt: disposition.receivedAt.toISOString(),
    bufferUntil: disposition.bufferUntil.toISOString() };
  // 原件写入前使用和将来回读相同的合同，避免成功后才发现无法解析收据。
  if (!cleaningSourceSchema.safeParse(source).success) throw invalid();
  return { work, disposition, source };
}

export async function cleaningOrigin(tx: Tx, scope: Scope, id: string, workWhere: Prisma.RentalWorkOrderWhereInput,
  dispositionWhere: Prisma.RentalStockDispositionWhereInput) {
  const work = await tx.rentalWorkOrder.findFirst({ where: { ...scope, id, type: "cleaning", assetId: null,
    quantity: { gt: 1 }, AND: [workWhere] } });
  if (!work?.orderId || !work.dispositionId) throw unavailable();
  const disposition = await tx.rentalStockDisposition.findFirst({ where: { ...scope, id: work.dispositionId, AND: [dispositionWhere] } });
  if (!disposition) throw unavailable();
  return origin(work, disposition);
}

/** 旧入口只需知道是否已开始分批，不能凭最后一次整批状态释放或覆盖原份额。调用者持有原处置锁。 */
export async function hasCleaningBatches(tx: Tx, row: Pick<Disposition, "id" | "tenantId" | "workspaceId" | "orderId">) {
  const hits = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_order_idempotency_records
    WHERE "tenantId"=${row.tenantId} AND "workspaceId"=${row.workspaceId} AND "orderId"=${row.orderId}
      AND action=${cleaningNamespace} AND response#>>'{request,source,dispositionId}'=${row.id}
      AND response#>>'{receipt,status}'='committed' LIMIT 1`);
  return hits.length > 0;
}

type ReceiptRow = { orderId: string; status: string; idempotencyKey: string; requestHash: string; response: unknown;
  ledgerId: string | null; ledgerTime: Date | null; ledgerKey: string | null; delta: number | null };

async function readBatches(tx: Pick<Tx, "$queryRaw">, scope: Scope, works: WorkEvidence[], releasedIds?: string[]) {
  const orders = [...new Set(works.map(work => work.orderId))];
  const ids = works.map(work => work.id);
  // 查货对每处置只核一次原隔离，不能凭同池余额或另一批的释放补证。缺证时保留收据让下方拒绝该次恢复。
  const isolation = releasedIds ? sql`AND l."sourceDispositionId" IN (
    SELECT q.id FROM (${quarantineSources(scope, releasedIds)}) q GROUP BY q.id HAVING count(*)=1
  )` : empty;
  const rows = await tx.$queryRaw<ReceiptRow[]>(sql`SELECT r."orderId", r.status, r."idempotencyKey", r."requestHash", r.response,
      l.id AS "ledgerId", l."createdAt" AS "ledgerTime", l."idempotencyKey" AS "ledgerKey", l."maintenanceDelta" AS delta
    FROM rental_order_idempotency_records r
    JOIN rental_orders o ON o.id=r."orderId" AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=r."tenantId" AND l."workspaceId"=r."workspaceId"
      AND l.id=r.response#>>'{receipt,stockLedgerEntryId}' AND l."sourceDispositionId"=r.response#>>'{request,source,dispositionId}'
      AND l."sourceOrderId"=o.id AND l."sourceDocumentNo"=o."orderNo"
      AND l."sourceInspectionId" IS NOT DISTINCT FROM (r.response#>>'{request,source,inspectionId}')
      AND l."locationId"=r.response#>>'{request,source,locationId}' AND l."itemGroupId"=r.response#>>'{request,source,itemGroupId}'
      AND l."batchNo"=r.response#>>'{request,source,returnBatchKey}' AND l."entryKind"='single' AND l."operationType"='maintenance_release'
      AND l."quantityDelta"=0 AND l."onHandBefore"=l."onHandAfter" AND l."operationId"=r."idempotencyKey"
      AND l.reason=r.response#>>'{request,input,reason}' AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
      ${isolation}
    WHERE r."tenantId"=${scope.tenantId} AND r."workspaceId"=${scope.workspaceId} AND r."orderId" IN (${join(orders)})
      AND r.action=${cleaningNamespace} AND r.response#>>'{request,source,workOrderId}' IN (${join(ids)})
      AND r.response#>>'{receipt,status}'='committed'`);
  const grouped = new Map<string, CleaningOriginal[]>();
  for (const row of rows) {
    const parsed = cleaningOriginal.safeParse(row.response);
    if (!parsed.success || row.status !== "succeeded") throw invalid();
    const { receipt, request } = parsed.data;
    const { input, source } = request;
    if (receipt.status !== "committed" || row.requestHash !== requestFingerprint(request) || row.orderId !== source.orderId
      || receipt.workOrderId !== source.workOrderId || receipt.dispositionId !== source.dispositionId || receipt.action !== request.action
      || receipt.operationId !== row.idempotencyKey || receipt.operationId !== input.operationId || receipt.quantity !== input.quantity
      || receipt.revision !== input.expectedRevision + 1 || receipt.bufferUntil !== source.bufferUntil) throw invalid();
    if (receipt.action === "restore") {
      if (!receipt.stockLedgerEntryId || receipt.stockLedgerEntryId !== row.ledgerId || receipt.recordedAt !== row.ledgerTime?.toISOString()
        || row.ledgerKey !== cleaningReleaseKey(source.dispositionId, input.operationId) || row.delta !== -receipt.quantity
        || receipt.recordedAt < source.bufferUntil) throw invalid();
    } else if (receipt.stockLedgerEntryId !== null) throw invalid();
    const batch = grouped.get(source.workOrderId) ?? [];
    batch.push(parsed.data);
    grouped.set(source.workOrderId, batch);
  }
  for (const batch of grouped.values()) batch.sort((a, b) => a.request.input.expectedRevision - b.request.input.expectedRevision);
  return grouped;
}

function reconcile({ source, work, disposition }: { source: CleaningSource; work: WorkEvidence; disposition: DispositionEvidence },
  rows: CleaningOriginal[]) {
  let accepted = 0, restored = 0, last = source.receivedAt;
  let acceptedAt: string | undefined;
  for (const [index, { receipt, request }] of rows.entries()) {
    if (receipt.status !== "committed" || !isDeepStrictEqual(source, request.source) || receipt.revision !== index + 1
      || receipt.recordedAt < last) throw invalid();
    last = receipt.recordedAt;
    if (receipt.action === "accept") {
      accepted += receipt.quantity;
      acceptedAt = last;
    } else restored += receipt.quantity;
    if (restored > accepted || accepted > work.quantity || receipt.acceptedQuantity !== accepted || receipt.restoredQuantity !== restored
      || receipt.awaitingRestoreQuantity !== accepted - restored || receipt.unacceptedQuantity !== work.quantity - accepted) throw invalid();
  }
  if (restored !== disposition.restoredQuantity) throw invalid();
  if (rows.length && ((accepted === source.quantity) !== (work.status === "completed")
    || work.status === "completed" && acceptedAt !== work.reviewedAt?.toISOString()
    || work.status === "cancelled" && restored !== accepted
    || (restored === source.quantity) !== (disposition.status === "restored")
    || restored === source.quantity && disposition.restoredAt?.toISOString() !== last
    || disposition.status === "written_off" && work.status !== "cancelled")) throw invalid();
  return cleaningProgress(source, rows.length, accepted, restored);
}

/** 库存只核已经发生的分批释放。沿受管的工单读口取原处置，不取人员、工单内容或附件。
 * 每份释放必须有原收据，不能用当前型号允许新办分批来解释历史。 */
export async function verifyCleaningStockReleases(tx: Pick<Tx, "rentalWorkOrder" | "$queryRaw">, scope: Scope,
  locationId: string, expected: ReadonlyMap<string, string>) {
  if (!expected.size) return;
  const pool = { ...scope, locationId, assetId: null, itemGroupId: { in: [...new Set(expected.values())] } };
  const works = await tx.rentalWorkOrder.findMany({
    where: { ...pool, type: "cleaning", orderId: { not: null }, dispositionId: { in: [...expected.keys()] },
      // 同处置、同类型只有一个工单。其余关联工单须已经验收，沿原恢复入口的约束。
      disposition: { is: { ...pool, workOrders: { none: { ...scope, type: { not: "cleaning" }, status: { not: "completed" } } } } } },
    select: { id: true, tenantId: true, workspaceId: true, type: true, status: true, dispositionId: true, orderId: true,
      inspectionId: true, itemGroupId: true, locationId: true, assetId: true, quantity: true, reviewedAt: true,
      disposition: { select: { id: true, tenantId: true, workspaceId: true, status: true, orderId: true, inspectionId: true,
        itemGroupId: true, locationId: true, assetId: true, quantity: true, returnBatchKey: true, receivedAt: true,
        bufferUntil: true, restoredQuantity: true, restoredAt: true } } }
  });
  if (works.length !== expected.size || new Set(works.map(row => row.dispositionId)).size !== expected.size) throw invalid();
  const receipts = await readBatches(tx, scope, works, [...expected.keys()]);
  for (const work of works) {
    const { disposition } = work;
    if (!disposition || expected.get(disposition.id) !== work.itemGroupId
      || !reconcile(origin(work, disposition), receipts.get(work.id) ?? []).restoredQuantity) throw invalid();
  }
}

/** 列表按原可见工单分组批读。已走原整批验收的历史工单沿旧恢复入口显示。 */
export async function listCleaningProgress(tx: Tx, scope: Scope, works: Work[], dispositionWhere: Prisma.RentalStockDispositionWhereInput) {
  const candidates = works.filter(work => work.type === "cleaning" && work.quantity > 1 && !work.assetId && work.orderId && work.dispositionId);
  const result = new Map<string, RentalCleaningProgress>();
  for (let offset = 0; offset < candidates.length; offset += 200) {
    const batch = candidates.slice(offset, offset + 200);
    const groups = await tx.rentalItemGroup.findMany({ where: { ...scope, id: { in: batch.map(row => row.itemGroupId) },
      inventoryMode: "QUANTITY" }, select: { id: true } });
    const ids = new Set(groups.map(row => row.id));
    const dispositions = await tx.rentalStockDisposition.findMany({ where: { ...scope, id: { in: batch.map(row => row.dispositionId!) },
      AND: [dispositionWhere] }, include: { workOrders: { where: scope, select: { id: true, status: true } } } });
    const byId = new Map(dispositions.map(row => [row.id, row]));
    const eligible = batch.filter(work => byId.has(work.dispositionId!));
    if (!eligible.length) continue;
    const grouped = await readBatches(tx, scope, eligible);
    for (const work of eligible) {
      const rows = grouped.get(work.id) ?? [];
      // 当前型号只决定能否开始分批。历史进度取原收据，不能因型号配置变化丢失，也不能给旧整批记录补造进度。
      if (!rows.length && (!ids.has(work.itemGroupId) || !["pending", "in_progress", "pending_review"].includes(work.status))) continue;
      const disposition = byId.get(work.dispositionId!)!;
      if (disposition.workOrders.some(other => other.id !== work.id && other.status !== "completed")) continue;
      result.set(work.id, reconcile(origin(work, disposition), rows));
    }
  }
  return result;
}

export async function verifyCleaningReceipt(tx: Tx, item: Origin, original: CleaningOriginal) {
  if (!isDeepStrictEqual(item.source, original.request.source)) return false;
  if (original.receipt.status === "rejected") {
    // 拒绝没有库存流水，须按同一原键、原单与请求指纹核实，才允许客户端解除待核。
    const { tenantId, workspaceId, orderId } = item.source;
    const matched = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_order_idempotency_records
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId} AND action=${cleaningNamespace}
        AND "idempotencyKey"=${original.receipt.operationId} AND status='succeeded'
        AND "requestHash"=${requestFingerprint(original.request)} AND response=${JSON.stringify(original)}::jsonb`);
    return matched.length === 1;
  }
  const rows = (await readBatches(tx, item.source, [item.work])).get(item.work.id) ?? [];
  reconcile(item, rows);
  return isDeepStrictEqual(rows[original.receipt.revision - 1], original);
}

/** 同一预占可能拆出清洁和维修两个处置，只能消费该预占在实收地点确实入账的隔离份额。 */
function quarantineSources({ tenantId, workspaceId }: Scope, dispositionIds: string[]) {
  return sql`
    SELECT q.id,o."orderNo" FROM rental_stock_dispositions q
    JOIN rental_orders o ON o.id=q."orderId" AND o."tenantId"=q."tenantId" AND o."workspaceId"=q."workspaceId"
    JOIN rental_reservations r ON r."orderId"=o.id
      AND r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId" AND r."itemGroupId"=q."itemGroupId"
      AND starts_with(q."dedupeKey",q."returnBatchKey" || ':' || r.id || ':')
    JOIN rental_stock_ledger_entries l ON l."tenantId"=o."tenantId" AND l."workspaceId"=o."workspaceId"
      AND l."idempotencyKey"=('return-quarantine:' || encode(sha256(convert_to(o.id || ':' || q."returnBatchKey" || ':' || r.id,'UTF8')), 'hex'))
      AND l."entryKind"='single' AND l."operationType"='maintenance_quarantine' AND l."quantityDelta"=0
      AND l."sourceDocumentNo"=o."orderNo" AND l."maintenanceDelta" BETWEEN 1 AND r."releasedQuantity"
      AND r."releasedQuantity"<=r.quantity AND l."onHandBefore"=l."onHandAfter"
      AND l."maintenanceQuantity" BETWEEN l."maintenanceDelta" AND l."onHandAfter"
      AND l."locationId"=q."locationId" AND l."itemGroupId"=r."itemGroupId" AND l."sourceOrderId"=o.id
      AND l."batchNo"=q."returnBatchKey" AND l."sourceInspectionId" IS NOT DISTINCT FROM q."inspectionId"
    JOIN rental_item_groups g ON g.id=r."itemGroupId" AND g."workspaceId"=o."workspaceId" AND g."tenantId"=o."tenantId"
      AND g."inventoryMode"='quantity'
    JOIN rental_fulfillment_locations f ON f.id=l."locationId" AND f."workspaceId"=o."workspaceId" AND f."tenantId"=o."tenantId"
    WHERE q."tenantId"=${tenantId} AND q."workspaceId"=${workspaceId} AND q.id IN (${join(dispositionIds)}) AND q."assetId" IS NULL
      AND (l."sourceInspectionId" IS NULL OR EXISTS (SELECT 1 FROM rental_inspection_records i
        WHERE i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id
          AND i.id=l."sourceInspectionId" AND i.stage='return'))
      AND l."maintenanceDelta"=(SELECT sum(d.quantity) FROM rental_stock_dispositions d
        WHERE d."tenantId"=o."tenantId" AND d."workspaceId"=o."workspaceId" AND d."orderId"=o.id AND d."assetId" IS NULL
          AND d."itemGroupId"=r."itemGroupId" AND d."locationId"=l."locationId" AND d."returnBatchKey"=l."batchNo"
          AND d."inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId" AND starts_with(d."dedupeKey",l."batchNo" || ':' || r.id || ':')
          AND (d.status<>'restored' OR d."restoredAt"<>d."receivedAt" OR EXISTS (SELECT 1 FROM rental_stock_ledger_entries h
            WHERE h."tenantId"=d."tenantId" AND h."workspaceId"=d."workspaceId" AND h."sourceDispositionId"=d.id
              AND h."operationType"='maintenance_release')))`;
}

async function quarantineOrderNo(tx: Tx, { source, disposition }: Origin) {
  const rows = await tx.$queryRaw<{ orderNo: string }[]>(sql`${quarantineSources(source, [disposition.id])}
    AND o.id=${source.orderId} AND q."itemGroupId"=${source.itemGroupId} AND q."locationId"=${source.locationId}
    AND q."returnBatchKey"=${source.returnBatchKey} AND q."inspectionId" IS NOT DISTINCT FROM ${source.inspectionId}
    AND q."dedupeKey"=${disposition.dedupeKey} FOR SHARE OF g,f`);
  if (rows.length !== 1) throw new ConflictException("未能核对数量清洁的原归还批次与隔离流水，请核对库存台账");
  return rows[0].orderNo;
}

/** 只有取消后确实未验的余量可以核销，不能拿别的处置的隔离量补缺失收据。 */
export async function checkCleaningWriteOff(tx: Tx, disposition: Disposition) {
  if (!disposition.restoredQuantity && !await hasCleaningBatches(tx, disposition)) return;
  const { tenantId, workspaceId } = disposition;
  const work = await tx.rentalWorkOrder.findFirst({ where: { tenantId, workspaceId, dispositionId: disposition.id,
    type: "cleaning", status: "cancelled" } });
  if (!work) throw invalid();
  const item = origin(work, disposition);
  const rows = (await readBatches(tx, item.source, [work])).get(work.id);
  if (!rows || reconcile(item, rows).unacceptedQuantity !== disposition.quantity - disposition.restoredQuantity) throw invalid();
  await quarantineOrderNo(tx, item);
}

/** 余额行已锁定，同池其他处置必须仍有各自的隔离份额。 */
export async function checkCleaningHolds(tx: Tx, tenantId: string, workspaceId: string,
  target: Pick<Disposition, "itemGroupId" | "locationId">, heldQuantity: number) {
  const [held] = await tx.$queryRaw<{ required: bigint; valid: boolean }[]>(sql`
    SELECT SUM(quantity::bigint - "restoredQuantity")::bigint AS required,
      bool_and("restoredQuantity" >= 0 AND "restoredQuantity" < quantity) AS valid
    FROM rental_stock_dispositions WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "itemGroupId"=${target.itemGroupId} AND "locationId"=${target.locationId} AND "assetId" IS NULL
      AND status IN ('blocked','buffered')`);
  if (!held?.valid || held.required > heldQuantity) throw new ConflictException("隔离余额与待恢复处置不符，请先核对原库存流水");
}

/** 已持有原订单、处置及工单行锁。恢复只改处置与库存，避免污染已完成工单的费用确认版本。 */
export async function applyCleaningBatch(tx: Tx, item: Origin, request: CleaningRequest, operator: string,
  release: (orderNo: string) => Promise<{ id: string; createdAt: Date }>): Promise<CleaningResult> {
  const { work, disposition, source } = item;
  const { action, input } = request;
  const { tenantId, workspaceId } = source;
  if (!isDeepStrictEqual(request.source, source) || !["blocked", "buffered"].includes(disposition.status))
    throw new ConflictException("原清洁处置已结束或来源已变化");
  const others = await tx.rentalWorkOrder.count({ where: { tenantId, workspaceId, dispositionId: disposition.id,
    id: { not: work.id }, status: { not: "completed" } } });
  if (others) throw new ConflictException("同一处置仍有关联工单未验收，不能单独办理清洁恢复");
  const rows = (await readBatches(tx, source, [work])).get(work.id) ?? [];
  const before = reconcile(item, rows);
  if (before.revision !== input.expectedRevision || input.expectedSubmittedAt && input.expectedSubmittedAt !== work.submittedAt?.toISOString())
    throw new ConflictException("清洁进度或处理结果已变化，请刷新后重新核对");
  const orderNo = await quarantineOrderNo(tx, item);
  const now = new Date();
  const prior = rows.at(-1)?.receipt;
  if (now < disposition.receivedAt || prior?.status === "committed" && now.getTime() < Date.parse(prior.recordedAt)) throw invalid();
  let recordedAt = now;
  let stockLedgerEntryId: string | null = null;
  const workWhere = { tenantId, workspaceId, id: work.id, status: work.status, updatedAt: work.updatedAt };
  const dispositionWhere = { tenantId, workspaceId, id: disposition.id, status: disposition.status,
    restoredQuantity: before.restoredQuantity, updatedAt: disposition.updatedAt };
  const { quantity, reason, operationId } = input;
  let accepted = before.acceptedQuantity, restored = before.restoredQuantity;
  if (action === "accept") {
    if (work.status !== "pending_review" || !work.submittedAt || work.submittedAt > now || !work.result?.trim())
      throw new ConflictException("只有已提交处理结果的待验收清洁工单可分批验收");
    if (quantity > before.unacceptedQuantity) throw new ConflictException("本次验收数量超过尚未验收的清洁数量");
    accepted += quantity;
    const complete = accepted === work.quantity;
    const changed = await tx.rentalWorkOrder.updateMany({ where: workWhere, data: {
      status: complete ? "completed" : "pending_review", reviewedAt: now, reviewedBy: operator, reviewReason: reason, updatedAt: now
    } });
    if (changed.count !== 1) throw new ConflictException("清洁工单已变化，请刷新后核对");
    const held = await tx.rentalStockDisposition.updateMany({ where: dispositionWhere, data: {
      status: complete ? "buffered" : "blocked", blockReason: complete ? null : disposition.blockReason ?? "清洁尚未全部验收"
    } });
    if (held.count !== 1) throw new ConflictException("清洁验收时原处置已变化");
  } else {
    if (!["pending_review", "in_progress", "completed"].includes(work.status) || quantity > before.awaitingRestoreQuantity)
      throw new ConflictException("本次恢复数量超过已验收且尚未恢复的数量");
    if (now < disposition.bufferUntil) throw new ConflictException("归还后周转缓冲尚未结束，暂不能恢复可租");
    const ledger = await release(orderNo);
    recordedAt = ledger.createdAt;
    stockLedgerEntryId = ledger.id;
    if (recordedAt < now) throw invalid();
    restored += quantity;
    const changed = await tx.rentalStockDisposition.updateMany({ where: dispositionWhere, data: {
      restoredQuantity: restored, updatedAt: recordedAt,
      ...(restored === source.quantity ? { status: "restored", restoredBy: operator, restoredAt: recordedAt } : {})
    } });
    if (changed.count !== 1) throw new ConflictException("清洁恢复时原处置已变化");
  }
  const progress = cleaningProgress(source, before.revision + 1, accepted, restored);
  await tx.operationLog.create({ data: {
    tenantId, workspaceId, action: `rental.work_order.cleaning_${action}`, createdAt: recordedAt,
    detail: { workOrderId: work.id, workNo: work.workNo, dispositionId: disposition.id, actorId: request.actorId, operator,
      operationId, quantity, reason, stockLedgerEntryId, ...progress }
  } });
  return { status: "committed", workOrderId: work.id, dispositionId: disposition.id, action, operationId, quantity,
    ...progress, recordedAt: recordedAt.toISOString(), stockLedgerEntryId };
}
