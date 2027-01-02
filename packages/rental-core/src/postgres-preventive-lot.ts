/** 批次沿原工单、原操作收据和库存隔离流水办理。只在全数通过时结清周期，分次验收各保留自己的基线。 */
import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { requestFingerprint } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";
import { peakReservedQuantity } from "./occupancy";
import { readInventoryReservations } from "./postgres-inventory-reservations";
import { exitedQuantity } from "./postgres-asset-exit-facts";
import { preventiveLotProgress } from "./preventive-execution";
import type { PreventiveBaseline, PreventiveDue, PreventiveLot, PreventiveLotProgress } from "./preventive-maintenance";
import type { PreventiveAction } from "./postgres-preventive-work";

type Tx = Prisma.TransactionClient;
type Reader = Pick<Tx, "$queryRaw">;
type Scope = { tenantId: string; workspaceId: string };
export type LotMove = { ledgerId: string; event: PreventiveAction; progress: PreventiveLotProgress };
export type LotBaseline = { quantity: number; baseline: PreventiveBaseline; workOrderId?: string };
type Trail = { progress: PreventiveLotProgress; portions: LotBaseline[]; moves: Map<number, LotMove> };
const invalid = () => new ServiceUnavailableException("批次养护的原工单、验收份额或隔离流水无法核对");
const movementKey = (row: PreventiveAction) => "preventive:" + row.cycleId + ":" + row.revision;
export const preventiveExecutionAction = "rental.preventive.execution";

export function lotProgress(due: PreventiveDue, acceptedQuantity = 0): PreventiveLotProgress {
  const { target } = due;
  const quantity = due.lotProgress?.quantity ?? target.quantity;
  if (target.kind !== "lot" || !Number.isSafeInteger(quantity) || quantity > target.quantity || quantity < 1
    || !Number.isSafeInteger(acceptedQuantity) || acceptedQuantity < 0 || acceptedQuantity > quantity)
    throw invalid();
  return { lotId: target.id, quantity, unit: target.unit, acceptedQuantity, remainingQuantity: quantity - acceptedQuantity };
}

/** 仅取指定周期对应的原库存凭证。分次通过只产生实收据，周期表的唯一 passed 留给末次。 */
export async function lotTrails(tx: Reader, { tenantId, workspaceId }: Scope, ids: string[], through?: Date) {
  const trails = new Map<string, Trail>();
  if (!ids.length) return trails;
  type Row = { cycleId: string; lotId: string; unit: string; quantity: number; entryId: string; at: Date;
    operator: string; digest: string; key: string; delta: number; move: LotMove; valid: boolean };
  const rows = await tx.$queryRaw<Row[]>(sql`SELECT l."sourceDocumentNo" AS "cycleId",l."batchNo" AS "lotId",
      c.observation#>>'{target,unit}' AS unit,coalesce(c.observation#>'{lotProgress,quantity}',c.observation#>'{target,quantity}') AS quantity,
      l.id AS "entryId",l."createdAt" AS at,l.operator,l."requestFingerprint" AS digest,l."idempotencyKey" AS key,
      l."maintenanceDelta" AS delta,r.response->'lotMove' AS move,
      (l."entryKind"='single' AND l."quantityDelta"=0 AND l."onHandBefore"=l."onHandAfter"
        AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
        AND l."maintenanceQuantity"::bigint-l."maintenanceDelta" BETWEEN 0 AND l."onHandBefore"
        AND l."operationType"=CASE WHEN l."maintenanceDelta">0 THEN 'maintenance_quarantine' ELSE 'maintenance_release' END
        AND l."sourceDispositionId" IS NULL AND l."sourceOrderId" IS NULL AND l."sourceInspectionId" IS NULL
        AND l."locationId"=c."locationId" AND l."itemGroupId"=c.observation#>>'{target,itemGroupId}' AND c."targetId"=l."batchNo"
        AND r.response->>'lotId'=c."targetId" AND r.response->>'locationId'=c."locationId"
        AND r.response#>>'{receipt,action}'=CASE WHEN l."maintenanceDelta">0 THEN 'arrange' ELSE 'review' END
        AND (r.response#>'{receipt,acceptedNow}' IS NULL OR r.response#>'{receipt,acceptedNow}'=r.response#>'{lotMove,event,result,quantity}')
        AND r.response#>'{receipt,lotProgress}'=r.response#>'{lotMove,progress}' AND r.response#>>'{receipt,status}'='committed'
        AND r.response#>>'{receipt,workOrderId}'=r.response#>>'{lotMove,event,workOrderId}'
        AND r.response#>>'{receipt,operationId}'=r.response#>>'{lotMove,event,operationId}'
        AND r.response#>'{receipt,cycles}'=jsonb_build_array(jsonb_build_object('cycleId',c."cycleId",'revision',r.response#>'{lotMove,event,revision}'))
        AND EXISTS (SELECT 1 FROM rental_preventive_actions a JOIN rental_work_orders w
          ON w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId" AND w.id=a."workOrderId"
          WHERE a."tenantId"=l."tenantId" AND a."workspaceId"=l."workspaceId" AND a."cycleId"=c."cycleId" AND a.action='arrange'
            AND w."assetId" IS NULL AND w."orderId" IS NULL AND w."dispositionId" IS NULL AND w."itemGroupId"=l."itemGroupId"
            AND w."locationId"=l."locationId" AND w.id=r.response#>>'{receipt,workOrderId}'
            AND (r.response#>'{lotMove,progress,remainingQuantity}'<>'0'::jsonb OR w.status='completed')
            AND (l."maintenanceDelta"<0 OR a.body=r.response#>'{lotMove,event}' AND w.quantity=l."maintenanceDelta"))
        AND (r.response#>'{lotMove,progress,remainingQuantity}'<>'0'::jsonb OR EXISTS (
          SELECT 1 FROM rental_preventive_actions done WHERE done."tenantId"=c."tenantId" AND done."workspaceId"=c."workspaceId"
            AND done."completedCycleId"=c."cycleId" AND done.body=r.response#>'{lotMove,event}'))) AS valid
    FROM rental_stock_ledger_entries l LEFT JOIN rental_preventive_cycles c ON c."tenantId"=l."tenantId" AND c."workspaceId"=l."workspaceId"
      AND c.kind='lot' AND c."cycleId"=l."sourceDocumentNo"
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=l."tenantId" AND r."workspaceId"=l."workspaceId"
      AND r.action=${preventiveExecutionAction} AND r."idempotencyKey"=l."operationId" AND r.status='succeeded' AND r."orderId" IS NULL
    WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
      AND l."sourceDocumentNo" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      AND l."operationType" IN ('maintenance_quarantine','maintenance_release') AND starts_with(l."idempotencyKey",'preventive:')
      ${through ? sql`AND l."createdAt"<=${postgresUtc(through)}` : sql``}
    ORDER BY l."sourceDocumentNo",r.response#>'{lotMove,event,revision}'`);
  for (const row of rows) {
    const move = row.move, event = move?.event;
    if (!row.valid || !event || move.ledgerId !== row.entryId || requestFingerprint(move) !== row.digest
      || event.cycleId !== row.cycleId || movementKey(event) !== row.key || event.recordedAt !== row.at.toISOString()
      || event.recordedBy !== row.operator || event.controlId !== null || !Number.isSafeInteger(event.revision)
      || !preventiveLotProgress.safeParse(move.progress).success || move.progress.lotId !== row.lotId
      || move.progress.unit !== row.unit || move.progress.quantity !== row.quantity) throw invalid();
    const trail = trails.get(row.cycleId);
    if (!trail) {
      if (event.revision !== 1 || event.result || event.baseline || row.delta !== row.quantity || move.progress.acceptedQuantity) throw invalid();
      trails.set(row.cycleId, { progress: move.progress, portions: [], moves: new Map([[event.revision, move]]) });
      continue;
    }
    const baseline = event.baseline;
    if (trail.moves.has(event.revision) || event.revision <= 1 || event.result?.decision !== "passed"
      || event.result.expectedRevision !== event.revision - 1 || event.result.cycleId !== row.cycleId
      || event.result.quantity !== -row.delta || row.delta >= 0 || trail.progress.acceptedQuantity - row.delta !== move.progress.acceptedQuantity
      || baseline?.source?.type !== "acceptance" || baseline.source.id !== row.cycleId || baseline.source.revision !== event.revision
      || baseline.at !== event.recordedAt || baseline.at < (trail.portions.at(-1)?.baseline.at ?? trail.moves.get(1)!.event.recordedAt)) throw invalid();
    trail.moves.set(event.revision, move);
    trail.progress = move.progress;
    trail.portions.push({ quantity: -row.delta, baseline, workOrderId: event.workOrderId });
  }
  return trails;
}

/** 维护量只认仍有原件的周期。核对末次恢复时，从通过和库存两端取证，防止漏掉缺流水或缺验收的记录。 */
async function poolTrails(tx: Reader, scope: Scope, locationId: string, groups: string[], latest: boolean) {
  if (!groups.length) return [];
  const { tenantId, workspaceId } = scope;
  const rows = await tx.$queryRaw<{ itemGroupId: string; cycleId: string; completed: boolean }[]>(sql`
    WITH requested AS (SELECT unnest(ARRAY[${join([...new Set(groups)])}]::text[]) AS id),
    arranged AS (
      SELECT q.id,c."cycleId",done."recordedAt" FROM requested q JOIN rental_preventive_cycles c ON c."tenantId"=${tenantId}
        AND c."workspaceId"=${workspaceId} AND c."locationId"=${locationId} AND c.kind='lot' AND c.observation#>>'{target,itemGroupId}'=q.id
      JOIN rental_preventive_actions a ON a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId"
        AND a."cycleId"=c."cycleId" AND a.revision=1 AND a.action='arrange'
      LEFT JOIN rental_preventive_actions done ON done."tenantId"=c."tenantId" AND done."workspaceId"=c."workspaceId"
        AND done."completedCycleId"=c."cycleId"
    ) SELECT id AS "itemGroupId","cycleId",false AS completed FROM arranged WHERE "recordedAt" IS NULL
    ${latest ? sql`UNION SELECT id,"cycleId",true FROM (
        SELECT *,max("recordedAt") OVER (PARTITION BY id) AS latest FROM arranged
      ) confirmed WHERE "recordedAt"=latest
      UNION SELECT q.id,last."sourceDocumentNo",true FROM requested q CROSS JOIN LATERAL (
        SELECT l."sourceDocumentNo" FROM rental_stock_ledger_entries l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
          AND l."locationId"=${locationId} AND l."itemGroupId"=q.id AND l."operationType"='maintenance_release'
          AND starts_with(l."idempotencyKey",'preventive:') ORDER BY l."createdAt" DESC FETCH FIRST 1 ROW WITH TIES
      ) last WHERE NOT EXISTS (SELECT 1 FROM arranged p WHERE p.id=q.id AND p."cycleId"=last."sourceDocumentNo" AND p."recordedAt" IS NULL)` : sql``}`);
  const trails = await lotTrails(tx, scope, [...new Set(rows.map(row => row.cycleId))]);
  return rows.map(row => {
    const trail = trails.get(row.cycleId);
    if (!trail || row.completed !== (trail.progress.remainingQuantity === 0)) throw invalid();
    return { itemGroupId: row.itemGroupId, cycleId: row.cycleId, progress: trail.progress };
  });
}

export async function preventivePoolHolds(tx: Reader, scope: Scope, locationId: string, groups: string[], latest = false) {
  const held = new Map<string, number>();
  for (const row of await poolTrails(tx, scope, locationId, groups, latest)) {
    held.set(row.itemGroupId, (held.get(row.itemGroupId) ?? 0) + row.progress.remainingQuantity);
  }
  return held;
}

/** 重排沿用取消前仍在隔离的原份额。首次安排和每次验收分别与原余额、同池处置及所有未结周期对账。 */
export async function changeLotHold(tx: Tx, scope: Scope, lot: PreventiveLot, due: PreventiveDue, event: PreventiveAction,
  key: string, previous: PreventiveLotProgress | undefined) {
  const { tenantId, workspaceId } = scope, { itemGroupId, locationId } = due.target;
  const { lotId, unit } = lot, at = new Date(event.recordedAt);
  const passed = event.result?.quantity ?? 0;
  const progress = lotProgress(due, (previous?.acceptedQuantity ?? 0) + passed);
  const [source] = await tx.$queryRaw<{ quantity: number }[]>(sql`SELECT b.quantity FROM rental_operating_lots b
    JOIN rental_item_groups g ON g."tenantId"=b."tenantId" AND g."workspaceId"=b."workspaceId" AND g.id=b."itemGroupId"
    WHERE b."tenantId"=${tenantId} AND b."workspaceId"=${workspaceId} AND b.id=${lotId} AND b."locationId"=${locationId}
      AND b.revision=${lot.revision} AND b."effectiveTo" IS NULL AND b."itemGroupId"=${itemGroupId} AND b.body->>'unit'=${unit}
      AND g.unit=${unit} AND g."inventoryMode"::text='quantity' FOR UPDATE OF b,g`);
  if (!source || due.target.id !== lotId || unit !== due.target.unit || due.target.quantity !== lot.quantity
    || lot.quantity > source.quantity - await exitedQuantity(tx, tenantId, workspaceId, "lot", lotId))
    throw new ConflictException("养护批次已拆并、退出或变更，请核对原件");
  const [balance] = await tx.$queryRaw<{ id: string; onHandQuantity: number; maintenanceQuantity: number; reservedQuantity: number }[]>(sql`
    SELECT id,"onHandQuantity","maintenanceQuantity","reservedQuantity" FROM rental_stock_balances WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${workspaceId} AND "locationId"=${locationId} AND "itemGroupId"=${itemGroupId} FOR UPDATE`);
  if (!balance) throw new ConflictException("原地点缺少批次库存台账");
  const holds = await poolTrails(tx, scope, locationId, [itemGroupId], false);
  const [returns] = await tx.$queryRaw<{ quantity: bigint; valid: boolean }[]>(sql`SELECT coalesce(sum(quantity-"restoredQuantity"),0) AS quantity,
      coalesce(bool_and("restoredQuantity">=0 AND "restoredQuantity"<quantity),true) AS valid FROM rental_stock_dispositions
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "itemGroupId"=${itemGroupId} AND "locationId"=${locationId}
      AND "assetId" IS NULL AND status IN ('blocked','buffered')`);
  const owned = holds.find(row => row.cycleId === event.cycleId && row.progress.lotId === lotId);
  if (!returns.valid || owned?.progress.remainingQuantity !== previous?.remainingQuantity
    || holds.reduce((sum, row) => sum + BigInt(row.progress.remainingQuantity), returns.quantity) > balance.maintenanceQuantity) throw invalid();
  if (!passed && previous) return { progress };
  if (!previous && holds.some(row => row.progress.lotId === lotId)) throw new ConflictException("该批次尚有未结养护份额，请先核对原工单");
  const delta = passed ? -passed : progress.quantity;
  const next = balance.maintenanceQuantity + delta;
  const reservations = await readInventoryReservations(tx, tenantId, workspaceId, at,
    { itemGroupIds: [itemGroupId], locationIds: [locationId], assetIds: [] });
  const reserved = Math.max(balance.reservedQuantity, peakReservedQuantity(reservations, event.recordedAt, "9999-12-31T00:00:00.000Z"));
  if (next < 0 || next > balance.onHandQuantity || delta > 0 && next + reserved > balance.onHandQuantity)
    throw new ConflictException("批次养护与现有预约、实领或其他库存隔离冲突");
  const written = await tx.rentalStockBalance.updateMany({ where: { id: balance.id, tenantId, workspaceId,
    maintenanceQuantity: balance.maintenanceQuantity }, data: { maintenanceQuantity: next } });
  if (written.count !== 1) throw invalid();
  const move: LotMove = { ledgerId: randomUUID(), event, progress };
  await tx.rentalStockLedgerEntry.create({ data: { id: move.ledgerId, tenantId, workspaceId, operationId: key, entryKind: "single",
    operationType: delta > 0 ? "maintenance_quarantine" : "maintenance_release", itemGroupId, locationId,
    quantityDelta: 0, onHandBefore: balance.onHandQuantity, onHandAfter: balance.onHandQuantity,
    maintenanceDelta: delta, maintenanceQuantity: next, reservedQuantity: reserved, reason: event.reason,
    batchNo: lotId, sourceDocumentNo: event.cycleId, idempotencyKey: movementKey(event),
    requestFingerprint: requestFingerprint(move), operator: event.recordedBy, createdAt: at } });
  return { progress, move };
}
