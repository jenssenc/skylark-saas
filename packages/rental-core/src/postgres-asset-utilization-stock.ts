/** 数量库存只沿原地点流水积分。经营批次在册从原接收、拆并与交接取证，不能以同名批号分配订单。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { RentalRuleConfig } from "./contracts";
import { missingReservation, readReservationTimeline, readStockTimeline, reservationCutoff,
  type StockTimeAdjustment, type StockTimeEntry } from "./asset-utilization-history";
import { carrierEvidence, poolKey, readLotPossessions, readStockPossessions, stockWindows, warehouseReceipt,
  type Shipment, type StockRead, type UtilizationPool, type UtilizationSourceScope } from "./postgres-asset-utilization-possession";
import { readLotMappings, type LotRead, type LotSourceBatchReader, type LotSourceReader } from "./postgres-asset-utilization-lot";
import { exitPhysicalEvidence } from "./postgres-asset-exit-facts";
import { readDispatchStockTimings } from "./postgres-dispatch-stock-evidence";
import { originalAssetTime } from "./postgres-asset-control-time";
import { utilizationExitSource, type UtilizationExitAccess } from "./postgres-asset-utilization-exit";
import { listCleaningProgress } from "./postgres-work-order-cleaning";
import { lotTrails } from "./postgres-preventive-lot";
import { cleaningNamespace } from "./work-order-cleaning";
import { postgresUtc } from "./postgres-utc";
import { markLimitedViews, UtilizationReadLimit } from "./postgres-asset-utilization-batch";
import { accountingFactRevision, accountingFactRows, type AccountingFactObserver } from "./asset-accounting-fact-version";

const maxRows = 10000;
function bounded<T>(rows: T[]) {
  if (rows.length > maxRows) throw new UtilizationReadLimit("数量库存的原始来源");
  return rows;
}

/** 批次取全部实际交接。地点库存核期初和窗内的退出流水，并补查已交接但窗后才登记的减量。 */
async function stockHandovers(tx: Tx, { tenantId, workspaceId, assertExit }: UtilizationSourceScope,
  target: { lots: LotRead[] } | { stocks: StockRead[]; openings: Map<string, number> }, detailed = false) {
  const lots = "lots" in target;
  const through = postgresUtc(new Date((lots ? target.lots : target.stocks)[0].history.asOf));
  const selected = lots ? sql`JOIN (VALUES ${join(target.lots.map(({ lot, until }) => sql`(${lot.id}::text,${postgresUtc(new Date(until))})`))}
    ) AS requested(id,hi) ON requested.id=d."lotId" AND d."handedOverAt"<requested.hi`
    : sql`JOIN ${stockWindows(target.stocks, target.openings)} ON requested."itemGroupId"=l."itemGroupId" AND requested."locationId"=l."locationId"
        AND LEAST(d."handedOverAt",l."createdAt")<requested.hi AND GREATEST(d."handedOverAt",l."createdAt")>=requested.lo`;
  type Handover = UtilizationExitAccess & { lotId: string; id: string; at: Date; recordedAt: Date; postedAt: Date | null;
    quantity: number; prior: unknown; remaining: unknown; itemGroupId: string; stockLocationId: string; verified: boolean;
    exitId?: string; basisVersion?: string };
  const rows = bounded(await tx.$queryRaw<Handover[]>(sql`
    SELECT d."lotId",d."stockLedgerEntryId" AS id,d."handedOverAt" AS at,d."recordedAt",l."createdAt" AS "postedAt",d.quantity,
      x.body#>'{source,exitedQuantity}' AS prior,x.body#>'{source,remainingQuantity}' AS remaining,
      x."createdBy",x."locationId",x."targetLocationId",l."itemGroupId",l."locationId" AS "stockLocationId",
      (x.id IS NOT NULL AND ${exitPhysicalEvidence("lot")} AND d."handedOverAt"<=d."recordedAt"
        AND l."createdAt"<=${through}) AS verified
      ${detailed ? sql`,d."exitId",encode(sha256(convert_to(jsonb_build_object('exit',to_jsonb(x),
        'handover',to_jsonb(d),'stock',to_jsonb(l))::text,'UTF8')),'hex') AS "basisVersion"` : sql``}
    ${utilizationExitSource}
    LEFT JOIN rental_stock_ledger_entries l ON l."tenantId"=d."tenantId"
      AND l."workspaceId"=d."workspaceId" AND l.id=d."stockLedgerEntryId"
      ${selected}
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."recordedAt"<=${through}
    ORDER BY d."recordedAt",prior,d."exitId" LIMIT ${maxRows + 1}`));
  for (const row of rows) if (row.verified) assertExit(row);
  return rows;
}

/** 时间核算与按需出租交接共用原在册段。期初前的部分实交沿原余量核减，未知后段保留缺口。 */
export async function readLotRegistered(tx: Tx, scope: UtilizationSourceScope, reads: LotRead[], observe?: AccountingFactObserver) {
  const ending = new Map<string, { quantity: number; since: number }>();
  if (!reads.length) return ending;
  const ids = reads.map(read => read.lot.id);
  const exits = await stockHandovers(tx, scope, { lots: reads }, !!observe);
  const byLot = new Map<string, typeof exits>();
  for (const row of exits) {
    const rows = byLot.get(row.lotId) ?? [];
    rows.push(row);
    byLot.set(row.lotId, rows);
  }
  // 退出单标为已处置但交接行丢失，同样不能把完整批次算作仍在册。仅返回本次有权核对的批次键。
  const missing = await tx.$queryRaw<Array<{ id: string; exitId?: string; basisVersion?: string }>>(sql`SELECT DISTINCT x."targetId" AS id
    ${observe ? sql`,x.id AS "exitId",encode(sha256(convert_to(to_jsonb(x)::text,'UTF8')),'hex') AS "basisVersion"` : sql``}
    FROM rental_asset_exits x
    WHERE x."tenantId"=${scope.tenantId} AND x."workspaceId"=${scope.workspaceId} AND x.kind='lot'
      AND x.status='disposed' AND x."targetId" IN (${join(ids)})
      AND (${originalAssetTime(sql`x.body#>>'{disposition,recordedAt}'`)}>${postgresUtc(new Date(reads[0].history.asOf))}) IS NOT TRUE
      AND NOT EXISTS (SELECT 1 FROM rental_asset_exit_dispositions d WHERE d."tenantId"=x."tenantId"
        AND d."workspaceId"=x."workspaceId" AND d."lotId"=x."targetId" AND d."exitId"=x.id)`);
  const unlinked = new Set(missing.map(row => row.id));
  for (const { lot, history, until } of reads) {
    observe?.(lot.id, "registration", accountingFactRevision({
      exits: accountingFactRows(byLot.get(lot.id) ?? [], row => row.exitId ?? row.id),
      missing: accountingFactRows(missing.filter(row => row.id === lot.id), row => row.exitId ?? row.id)
    }));
    const activated = Date.parse(lot.effectiveFrom);
    let from = activated, quantity = lot.quantity, sourceId = lot.id, lastRecorded = -Infinity;
    if (unlinked.has(lot.id)) {
      history.gap("ledger_conflict", activated, until, lot.id);
      continue;
    }
    // 先核每次登记冻结的已退量和余量。同毫秒的前后次由原余量决定，只有实际交接切分在册时间。
    for (const exit of byLot.get(lot.id) ?? []) {
      const at = exit.at.getTime();
      if (!exit.verified || exit.itemGroupId !== lot.itemGroupId || exit.stockLocationId !== lot.locationId
        || exit.prior !== lot.quantity - quantity || exit.remaining !== quantity || at < lastRecorded
        || at < from || at >= until || exit.quantity <= 0 || exit.quantity > quantity) {
        // 晚登记的失配原件若倒指较早交接，冲突必须覆盖该较早区间；前面的有据段仍可核对。
        const uncertainFrom = Number.isFinite(at) ? Math.max(activated, Math.min(from, at)) : from;
        history.gap("ledger_conflict", uncertainFrom, until, lot.id);
        quantity = 0;
        break;
      }
      history.add("registered", sourceId, lot.locationId, from, at, quantity);
      quantity -= exit.quantity;
      from = at;
      lastRecorded = exit.recordedAt.getTime();
      sourceId = exit.id;
    }
    history.add("registered", sourceId, lot.locationId, from, until, quantity);
    ending.set(lot.id, { quantity, since: from });
  }
  return ending;
}

/** 跨月只查一次实际隔离。取消和重排都不动库存，分次通过只在对应释放时点扣减。 */
async function readLotMaintenance(tx: Tx, scope: UtilizationSourceScope, reads: LotRead[], workWhere?: Prisma.RentalWorkOrderWhereInput) {
  const { tenantId, workspaceId } = scope;
  const windows = reads.map(({ lot, history, until }) => sql`(${lot.id}::text,${new Date(history.start)}::timestamptz,${new Date(until)}::timestamptz)`);
  const cycles = bounded(await tx.$queryRaw<{ cycleId: string; id: string; start: Date; finish: Date | null }[]>(sql`
    SELECT c."cycleId",q.id,a."recordedAt" AS start,b."recordedAt" AS finish FROM (VALUES ${join(windows)}) q(id,lo,hi)
    JOIN rental_preventive_cycles c ON c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c.kind='lot'
      AND c."targetId"=q.id AND c."recordedAt"<q.hi
    JOIN rental_preventive_actions a ON a."tenantId"=c."tenantId" AND a."workspaceId"=c."workspaceId"
      AND a."cycleId"=c."cycleId" AND a.revision=1 AND a.action='arrange' AND a."recordedAt"<q.hi
    LEFT JOIN rental_preventive_actions b ON b."tenantId"=c."tenantId" AND b."workspaceId"=c."workspaceId"
      AND b."completedCycleId"=c."cycleId" AND b."recordedAt"<q.hi
    WHERE b."recordedAt" IS NULL OR b."recordedAt">q.lo ORDER BY q.id,a."recordedAt",c."cycleId" LIMIT ${maxRows + 1}`));
  if (!cycles.length) return;
  const selected = new Map(reads.map(item => [item.lot.id, item]));
  if (!workWhere) {
    for (const row of cycles) {
      const { history, until } = selected.get(row.id)!;
      history.gap("scope_limited", row.start.getTime(), row.finish?.getTime() ?? until);
    }
    return;
  }
  const lastInstant = Math.max(...reads.map(item => item.until)) - 1;
  const trails = await lotTrails(tx, scope, cycles.map(row => row.cycleId), new Date(lastInstant));
  const workIds = new Set<string>();
  for (const row of cycles) {
    const trail = trails.get(row.cycleId), item = selected.get(row.id)!;
    if (trail) for (const move of trail.moves.values()) {
      if (Date.parse(move.event.recordedAt) < item.until) workIds.add(move.event.workOrderId);
    }
  }
  const ids = bounded([...workIds]), visible = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += 1000) {
    const works = await tx.rentalWorkOrder.findMany({ where: { tenantId, workspaceId,
      AND: [workWhere], id: { in: ids.slice(offset, offset + 1000) } }, select: { id: true } });
    for (const work of works) visible.add(work.id);
  }
  for (const row of cycles) {
    const { lot, history, until } = selected.get(row.id)!;
    const end = row.finish?.getTime() ?? until;
    const trail = trails.get(row.cycleId);
    if (!trail || trail.progress.lotId !== lot.id || trail.progress.unit !== lot.unit
      || trail.moves.get(1)?.event.recordedAt !== row.start.toISOString()) {
      history.gap("ledger_conflict", row.start.getTime(), end);
      continue;
    }
    let from = row.start.getTime(), quantity = 0, source = "";
    for (const { event, progress, ledgerId } of trail.moves.values()) {
      const at = Date.parse(event.recordedAt);
      if (at >= until) break;
      if (source) history.add("maintenance", source, lot.locationId, from, at, quantity);
      if (!visible.has(event.workOrderId)) {
        history.gap("scope_limited", at, end);
        source = "";
        break;
      }
      from = at;
      quantity = progress.remainingQuantity;
      source = ledgerId;
    }
    if (source && row.finish && (from !== end || quantity)) history.gap("ledger_conflict", row.start.getTime(), end);
    else if (source && quantity) history.add("maintenance", source, lot.locationId, from, end, quantity);
  }
}

/** 按原批次键跨池合读。各批自登记至各自期末核对退出，期初前的部分退出也须扣除。 */
export async function readLotUtilization(tx: Tx, scope: UtilizationSourceScope, reads: LotRead[],
  readRentLot?: LotSourceReader, readLots?: LotSourceBatchReader, workWhere?: Prisma.RentalWorkOrderWhereInput) {
  const ending = await readLotRegistered(tx, scope, reads);
  await readLotMaintenance(tx, scope, reads, workWhere);
  if (!readRentLot) for (const { lot, history, until } of reads) {
    const state = ending.get(lot.id);
    if (state) history.gap("scope_limited", Date.parse(lot.effectiveFrom), state.quantity ? until : state.since);
  }
  if (readRentLot) {
    const mappings = await readLotMappings(tx, scope, reads, readRentLot, readLots);
    await readLotPossessions(tx, scope, [...mappings.values()]);
  }
}

/** 旧整批恢复按处置时点修正流水默认时间。清洁分次恢复的流水时间即本次交接时间，不能套用最后一次恢复时点。 */
async function stockTimings(tx: Tx, scope: UtilizationSourceScope, stocks: StockRead[], ids: string[],
  carrier: ReadonlyMap<string, Shipment>, dispatchIds: ReadonlySet<string>): Promise<StockTimeAdjustment[]> {
  if (!ids.length) return [];
  const dispatchTimings = await readDispatchStockTimings(tx, scope, [...dispatchIds]);
  const ordinaryIds = ids.filter(id => !dispatchIds.has(id));
  if (!ordinaryIds.length) {
    if (dispatchTimings.length !== ids.length) throw new ConflictException("运输处置与原库存流水无法逐项对应");
    return dispatchTimings;
  }
  const { tenantId, workspaceId, orders, locations } = scope;
  const pools = stocks.map(row => row.pool);
  type Adjustment = StockTimeAdjustment & { cleaningId: string | null; peerLocation: string | null; carrierOrder: string | null };
  const rows = await tx.$queryRaw<Adjustment[]>(sql`
    WITH requested AS (
      SELECT l.id,l."tenantId",l."workspaceId",l."itemGroupId",l."locationId",l."operationType",l."operationId",l."entryKind",l."createdAt",
        l."sourceDispositionId",l."sourceOrderId",l."sourceInspectionId",l."batchNo",l."idempotencyKey",l."requestFingerprint",
        l."quantityDelta",l."maintenanceDelta",l."sourceDocumentNo",l.operator,o."fulfillmentMode",
        coalesce(o."returnLocationId",o."fulfillmentLocationId") AS "returnLocationId",
        (o.id IS NOT NULL AND (l."sourceInspectionId" IS NULL OR i.id IS NOT NULL)
          AND l."onHandAfter"::bigint-l."onHandBefore"=l."quantityDelta"
          AND l."maintenanceQuantity" BETWEEN 0 AND l."onHandAfter"
          AND l."maintenanceQuantity"::bigint-l."maintenanceDelta" BETWEEN 0 AND l."onHandBefore") AS "verifiedOrder"
      FROM rental_stock_ledger_entries l
      LEFT JOIN rental_orders o ON o.id=l."sourceOrderId" AND o."tenantId"=l."tenantId" AND o."workspaceId"=l."workspaceId"
        AND o."orderNo"=l."sourceDocumentNo"
      LEFT JOIN rental_inspection_records i ON i.id=l."sourceInspectionId" AND i."orderId"=o.id AND i.stage='return'
        AND i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId"
      WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        AND (l."itemGroupId",l."locationId") IN (${join(pools.map(pool => sql`(${pool.itemGroupId},${pool.locationId})`))})
        AND l.id IN (${join(ordinaryIds)})
    )
    SELECT l.id,l."createdAt" AS "postedAt",l."quantityDelta",l."maintenanceDelta",
      CASE WHEN l."operationType"='maintenance_release' AND c.id IS NULL THEN d."restoredAt" ELSE l."createdAt" END AS at,
      (l."verifiedOrder" AND l."entryKind"='single' AND l."maintenanceDelta"<0 AND d."bufferUntil">=d."receivedAt"
        AND d."restoredQuantity" BETWEEN 0 AND d.quantity AND CASE
          WHEN l."operationType"='maintenance_write_off' THEN d.status='written_off'
            AND l."idempotencyKey"='disposition:' || d.id || ':maintenance-write-off'
            AND l."quantityDelta"=l."maintenanceDelta" AND -l."quantityDelta"::bigint=d.quantity-d."restoredQuantity"::bigint
          WHEN c.id IS NULL THEN l."quantityDelta"=0 AND l."idempotencyKey"='disposition:' || d.id || ':maintenance-release'
            AND d.status='restored' AND d."restoredQuantity"=d.quantity AND -l."maintenanceDelta"::bigint=d.quantity
            AND d."restoredBy"=l.operator AND d."restoredAt">=d."bufferUntil"
          ELSE l."quantityDelta"=0 AND c.response#>>'{request,source,workOrderId}' IS NOT NULL
            AND l."createdAt">=d."bufferUntil" AND -l."maintenanceDelta"::bigint<=d."restoredQuantity" END) AS verified,
      c.response#>>'{request,source,workOrderId}' AS "cleaningId",NULL::text AS "peerLocation",NULL::text AS "carrierOrder"
    FROM requested l LEFT JOIN rental_stock_dispositions d ON d.id=l."sourceDispositionId"
      AND d."tenantId"=l."tenantId" AND d."workspaceId"=l."workspaceId" AND d."assetId" IS NULL
      AND d."orderId"=l."sourceOrderId" AND d."itemGroupId"=l."itemGroupId" AND d."locationId"=l."locationId"
      AND d."returnBatchKey"=l."batchNo" AND d."inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
    LEFT JOIN rental_order_idempotency_records c ON l."operationType"='maintenance_release'
      AND c."tenantId"=d."tenantId" AND c."workspaceId"=d."workspaceId"
      AND c."orderId"=d."orderId" AND c.action=${cleaningNamespace} AND c."idempotencyKey"=l."operationId" AND c.status='succeeded'
      AND c.response#>>'{receipt,status}'='committed' AND c.response#>>'{receipt,action}'='restore'
      AND c.response#>>'{receipt,stockLedgerEntryId}'=l.id AND c.response#>>'{request,source,dispositionId}'=d.id
    WHERE l."operationType" IN ('maintenance_release','maintenance_write_off')
    UNION ALL
    SELECT l.id,l."createdAt",l."quantityDelta",l."maintenanceDelta",
      CASE WHEN l."operationType"='transfer' THEN l."createdAt" ELSE d.received END,
      CASE WHEN l."operationType"='maintenance_quarantine' THEN l."verifiedOrder" AND d.received=d.latest AND l."entryKind"='single'
        AND d.quantity BETWEEN 1 AND r."releasedQuantity" AND r."releasedQuantity"<=r.quantity
        AND l."quantityDelta"=0 AND l."maintenanceDelta">0 AND l."maintenanceDelta"=d.held
      ELSE peer.id IS NOT NULL AND peer."locationId"<>l."locationId" AND peer."quantityDelta"=-l."quantityDelta"::bigint
        AND l."quantityDelta"<>0 AND (l."entryKind"='out')=(l."quantityDelta"<0) AND l."maintenanceDelta"=0 AND peer."maintenanceDelta"=0
        AND peer."onHandAfter"::bigint-peer."onHandBefore"=peer."quantityDelta" AND peer."requestFingerprint"=l."requestFingerprint"
        AND peer."createdAt"=l."createdAt"
        AND CASE WHEN l."operationType"='transfer' THEN l."sourceOrderId" IS NULL
          ELSE l."verifiedOrder" AND d.received=d.latest AND d.quantity=abs(l."quantityDelta"::bigint)
            AND l."returnLocationId"=CASE WHEN l."entryKind"='out' THEN peer."locationId" ELSE l."locationId" END
            AND d.quantity<=r."releasedQuantity" AND r."releasedQuantity"<=r.quantity END
      END,NULL::text,peer."locationId",
      CASE WHEN l."operationType"='return_transfer' AND l."fulfillmentMode"='carrier_shipping' THEN l."sourceOrderId" END
    FROM requested l LEFT JOIN rental_stock_ledger_entries peer ON l."operationType" IN ('transfer','return_transfer')
      AND peer."workspaceId"=l."workspaceId" AND peer."tenantId"=l."tenantId" AND peer."idempotencyKey"=l."idempotencyKey"
      AND peer."entryKind"=CASE l."entryKind" WHEN 'out' THEN 'in' WHEN 'in' THEN 'out' END
      AND peer."operationType"=l."operationType" AND peer."operationId"=l."operationId" AND peer."itemGroupId"=l."itemGroupId"
      AND peer."sourceOrderId" IS NOT DISTINCT FROM l."sourceOrderId" AND peer."batchNo" IS NOT DISTINCT FROM l."batchNo"
      AND peer."sourceDocumentNo" IS NOT DISTINCT FROM l."sourceDocumentNo"
      AND peer."sourceInspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
    LEFT JOIN rental_reservations r ON r."tenantId"=l."tenantId" AND r."workspaceId"=l."workspaceId" AND r."orderId"=l."sourceOrderId"
      AND r."itemGroupId"=l."itemGroupId" AND (l."operationType"<>'return_transfer'
        OR r."locationId"=CASE WHEN l."entryKind"='out' THEN l."locationId" ELSE peer."locationId" END)
      AND l."idempotencyKey"=(CASE l."operationType" WHEN 'return_transfer' THEN 'return-transfer:' ELSE 'return-quarantine:' END
        || encode(sha256(convert_to(r."orderId" || ':' || l."batchNo" || ':' || r.id,'UTF8')), 'hex'))
    CROSS JOIN LATERAL (
      SELECT min("receivedAt") AS received,max("receivedAt") AS latest,sum(quantity) AS quantity,
        -- 同一预占内可同时有实收即恢复和隔离的份额。后续恢复必须仍计入当时的隔离量。
        sum(quantity) FILTER (WHERE l."operationType"='maintenance_quarantine' AND (s.status<>'restored'
          OR s."restoredAt"<>s."receivedAt" OR EXISTS (SELECT 1 FROM rental_stock_ledger_entries h
            WHERE h."tenantId"=s."tenantId" AND h."workspaceId"=s."workspaceId" AND h."sourceDispositionId"=s.id
              AND h."operationType"='maintenance_release'))) AS held
      FROM rental_stock_dispositions s WHERE "tenantId"=l."tenantId" AND "workspaceId"=l."workspaceId"
        AND "orderId"=l."sourceOrderId" AND "itemGroupId"=l."itemGroupId" AND "returnBatchKey"=l."batchNo" AND "assetId" IS NULL
        AND "locationId"=CASE WHEN l."entryKind"='out' THEN peer."locationId" ELSE l."locationId" END
        AND "inspectionId" IS NOT DISTINCT FROM l."sourceInspectionId"
        AND starts_with("dedupeKey",l."batchNo" || ':' || r.id || ':')
    ) d WHERE l."operationType" IN ('transfer','return_transfer','maintenance_quarantine')`);
  rows.push(...dispatchTimings.map(row => ({ ...row, cleaningId: null, peerLocation: null, carrierOrder: null })));
  if (rows.length !== ids.length || new Set(rows.map(row => row.id)).size !== ids.length)
    throw new ConflictException("调拨、归还或处置与库存流水无法逐项对应");
  if (locations && rows.some(row => row.peerLocation !== null && !locations.includes(row.peerLocation)))
    throw new ForbiddenException("库存调拨涉及当前授权以外的地点");
  // 只查收货店时，本批可能没有原店的领取分配。补获权订单的里程碑，让转出、转入使用同一验收边界。
  const shipments = [...new Set(rows.flatMap(row => row.carrierOrder ? [row.carrierOrder] : []))];
  if (shipments.length) {
    const visible = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: shipments }, AND: [orders] },
      select: { id: true, actualRentalStartAt: true } });
    if (visible.length !== shipments.length) throw new ForbiddenException("异地归还的原承运订单不在当前范围");
    const starts = new Map(visible.map(row => [row.id, row.actualRentalStartAt]));
    const more = await carrierEvidence(tx, scope, shipments.filter(id => !carrier.has(id)), stocks[0].history.asOf);
    for (const row of rows) {
      if (!row.carrierOrder) continue;
      const arrival = warehouseReceipt(carrier.get(row.carrierOrder) ?? more.get(row.carrierOrder), starts.get(row.carrierOrder)!, row.at);
      if (arrival === undefined) row.verified = false;
      else row.at = new Date(arrival);
    }
  }
  // 多次恢复只核一次原工单修订链。复用原校验核操作指纹、每次验收余量、释放键及对应流水的数量和时间。
  const cleaningIds = [...new Set(rows.flatMap(row => row.cleaningId === null ? [] : [row.cleaningId]))];
  if (cleaningIds.length) {
    const scope = { tenantId, workspaceId };
    const where = { OR: pools, assetId: null, order: { is: { ...scope, AND: [orders] } } };
    const works = await tx.rentalWorkOrder.findMany({ where: { ...scope, ...where, type: "cleaning", id: { in: cleaningIds } } });
    const progress = await listCleaningProgress(tx, scope, works, where);
    for (const row of rows) {
      if (row.cleaningId !== null && !progress.get(row.cleaningId)?.restoredQuantity) row.verified = false;
    }
  }
  return rows;
}

/** 一次部分取消可释放套装中的多种组件。按原预占键取前后像，不能用父行的套数抵组件件数。 */
async function stockCancellations(tx: Tx, { tenantId, workspaceId }: UtilizationSourceScope, ids: string[]) {
  type Cancellation = { id: string; reservationId: string; at: Date | null; quantity: unknown; verified: boolean };
  const result = new Map<string, Cancellation>();
  if (!ids.length) return result;
  const rows = await tx.$queryRaw<Cancellation[]>(sql`
    SELECT c.id,r.id AS "reservationId",c."appliedAt" AS at,post->'releasedQuantity' AS quantity,
      (prior->'quantity'=to_jsonb(r.quantity) AND post->'quantity'=to_jsonb(r.quantity)
        AND prior->'releasedQuantity'='0'::jsonb AND c."appliedAt">=r."createdAt") AS verified
    FROM rental_reservations r JOIN rental_order_changes c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId"
      AND c."orderId"=r."orderId" AND c.type='partial_line_cancel' AND c.status='applied'
      AND c.request->'lineIds' @> jsonb_build_array(r."orderLineId")
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."beforeSnapshot"->'reservations')='array'
      THEN c."beforeSnapshot"->'reservations' END) prior ON prior->>'id'=r.id
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'reservations')='array'
      THEN c."afterSnapshot"->'reservations' END) post ON post->>'id'=r.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.id IN (${join(ids)}) LIMIT ${maxRows + 1}`);
  for (const row of bounded(rows)) {
    // 正式变更只允许一次。重复修订或重复预占键都不能择一采用。
    if (result.has(row.reservationId)) row.verified = false;
    result.set(row.reservationId, row);
  }
  return result;
}

type LedgerEntry = StockTimeEntry & UtilizationPool & { operationType: string; idempotencyKey: string;
  assetExit: boolean; timingOnly: boolean; preventiveCycle: string | null };

/** 一批池共享查询，各池通过范围索引取期初、窗内和期末后首批。同毫秒的前后像须保留整组。 */
async function readLedgers(tx: Tx, scope: UtilizationSourceScope, stocks: StockRead[], carrier: ReadonlyMap<string, Shipment>) {
  const { tenantId, workspaceId } = scope;
  const asOf = postgresUtc(new Date(stocks[0].history.asOf));
  const entries = bounded(await tx.$queryRaw<LedgerEntry[]>(sql`
    SELECT requested."itemGroupId",requested."locationId",entries.* FROM ${stockWindows(stocks)}
    CROSS JOIN LATERAL (
      WITH ledger AS NOT MATERIALIZED (
        SELECT id,"operationType","createdAt","onHandBefore","onHandAfter","quantityDelta","maintenanceQuantity","maintenanceDelta",
          "sourceOrderId","sourceDispositionId","sourceDocumentNo","batchNo","idempotencyKey",
          CASE WHEN starts_with("idempotencyKey",'preventive:') AND "operationType" IN ('maintenance_quarantine','maintenance_release')
            THEN "sourceDocumentNo" END AS "preventiveCycle",
          starts_with("idempotencyKey",'asset-exit:') AS "assetExit"
        FROM rental_stock_ledger_entries l WHERE l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
          AND l."itemGroupId"=requested."itemGroupId" AND l."locationId"=requested."locationId" AND l."createdAt"<=${asOf}
      ), bounds AS (
        SELECT coalesce((SELECT max("createdAt") FROM ledger WHERE "createdAt"<requested.lo),requested.lo) AS first_at,
          coalesce((SELECT min("createdAt") FROM ledger WHERE "createdAt">=requested.hi),${asOf}) AS last_at
      ), relevant AS (
        SELECT l.*,false AS "timingOnly" FROM ledger l,bounds WHERE l."createdAt" BETWEEN first_at AND last_at
        UNION ALL
        -- 两个边界之外的记账也可能足月错位。只补有相交原交接的差量，不能把孤立后像接入连续余额链。
        SELECT l.*,true FROM ledger l,bounds WHERE l."createdAt" NOT BETWEEN first_at AND last_at
          AND (l."operationType" IN ('return_transfer','maintenance_quarantine','maintenance_release')
          AND EXISTS (
            SELECT 1 FROM rental_stock_dispositions d
            WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."assetId" IS NULL
              AND d."orderId"=l."sourceOrderId" AND d."itemGroupId"=requested."itemGroupId" AND d."returnBatchKey"=l."batchNo"
              AND CASE WHEN l."operationType"='maintenance_release' THEN d.id=l."sourceDispositionId"
                AND l."idempotencyKey"='disposition:' || d.id || ':maintenance-release'
                AND CASE WHEN l."createdAt"<first_at THEN d."restoredAt">requested.lo ELSE d."restoredAt"<requested.hi END
              WHEN l."createdAt"<first_at THEN d."receivedAt">requested.lo
              ELSE d."receivedAt"<requested.hi OR l."operationType"='return_transfer' AND EXISTS (
                SELECT 1 FROM rental_carrier_shipment_events e WHERE e."tenantId"=d."tenantId" AND e."workspaceId"=d."workspaceId"
                  AND e."orderId"=d."orderId" AND e.type='warehouse_received' AND e."createdAt"<=${asOf} AND e."occurredAt"<requested.hi
              ) END
          ) OR l."operationType"='scrap' AND l."createdAt">last_at
            AND starts_with(l."idempotencyKey",'dispatch-stock:') AND EXISTS (
            SELECT 1 FROM rental_dispatch_routes i
            WHERE i."tenantId"=${tenantId} AND i."workspaceId"=${workspaceId}
              AND i."routeId"=split_part(l."sourceDocumentNo",':',2) AND i.revision::text=split_part(l."sourceDocumentNo",':',3)
              AND i.body#>>'{command,action}'='incident' AND i.body#>>'{command,kind}' IN ('missing','lost')
              AND ${originalAssetTime(sql`i.body#>>'{command,occurredAt}'`)}<requested.hi
          ))
      )
      SELECT id,"operationType","createdAt","onHandBefore","onHandAfter","quantityDelta","maintenanceQuantity","maintenanceDelta",
        "assetExit","timingOnly","preventiveCycle","idempotencyKey" FROM relevant LIMIT ${maxRows + 1}
    ) entries LIMIT ${maxRows + 1}`));
  const batches = new Map(stocks.map(({ pool, history }) => [poolKey(pool), { pool, history,
    entries: [] as LedgerEntry[], timings: [] as StockTimeAdjustment[] }]));
  const timingPools = new Map<string, StockTimeAdjustment[]>();
  const cycles = new Set(entries.flatMap(row => row.preventiveCycle ? [row.preventiveCycle] : []));
  const moves = await lotTrails(tx, scope, [...cycles], new Date(stocks[0].history.asOf));
  const verified = new Set([...moves.values()].flatMap(trail => [...trail.moves.values()].map(move => move.ledgerId)));
  const adjusted = new Set(["transfer", "return_transfer", "maintenance_quarantine", "maintenance_release", "maintenance_write_off"]);
  for (const entry of entries) {
    const batch = batches.get(poolKey(entry))!;
    if (!entry.timingOnly) batch.entries.push(entry);
    if (entry.preventiveCycle) {
      // 养护按本次入账时间生效，不能套用归还处置的缓冲或末次恢复时点。
      if (!verified.has(entry.id)) batch.history.gap("ledger_conflict", batch.history.start, batch.history.end, entry.id);
    } else if (adjusted.has(entry.operationType)
      || entry.operationType === "scrap" && entry.idempotencyKey.startsWith("dispatch-stock:")) timingPools.set(entry.id, batch.timings);
  }
  const openings = new Map<string, number>(), current: UtilizationPool[] = [];
  for (const [key, { history, pool, entries }] of batches) {
    entries.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    openings.set(key, Math.min(history.start, entries[0]?.createdAt.getTime() ?? history.start));
    if (entries.length && entries.at(-1)!.createdAt.getTime() < history.end) current.push(pool);
  }
  const balances = current.length ? await tx.rentalStockBalance.findMany({ where: { tenantId, workspaceId, OR: current },
    select: { itemGroupId: true, locationId: true, onHandQuantity: true, maintenanceQuantity: true, updatedAt: true } }) : [];
  const balance = new Map(balances.map(row => [poolKey(row), row]));
  const exits = await stockHandovers(tx, scope, { stocks, openings });
  const linked = new Set(exits.map(row => row.id));
  for (const exit of exits) {
    const batch = batches.get(poolKey({ itemGroupId: exit.itemGroupId, locationId: exit.stockLocationId }))!;
    batch.timings.push({ ...exit, quantityDelta: -exit.quantity, maintenanceDelta: 0 });
  }
  const dispatchIds = new Set(entries.filter(entry => ["maintenance_quarantine", "scrap"].includes(entry.operationType)
    && entry.idempotencyKey.startsWith("dispatch-stock:")).map(entry => entry.id));
  const timings = await stockTimings(tx, scope, stocks, [...timingPools.keys()], carrier, dispatchIds);
  for (const timing of timings) timingPools.get(timing.id)!.push(timing);
  for (const [key, { history, pool, entries, timings }] of batches) {
    for (const row of entries) {
      if (row.assetExit && row.createdAt.getTime() < history.end && !linked.has(row.id))
        history.gap("ledger_conflict", history.start, history.end, row.id);
    }
    readStockTimeline(history, pool.locationId, entries, balance.get(key) ?? null, timings);
  }
}

// 期初可能只剩未领取预约的后缓冲。与整单查货使用相同的原单分钟数和半开边界，异常值留待原件核对。
const reservationOrder = sql`JOIN rental_orders o ON o.id=r."orderId" AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
  CROSS JOIN LATERAL (SELECT coalesce(o."ruleSnapshot"#>>'{fulfillment,returnBufferMinutes}','0') AS minutes) buffer`;
function reservationTail(lo: ReturnType<typeof sql>) {
  return sql`r."endAt"<=${lo} AND r.status IN ('soft','confirmed','cancelled','expired')
    AND (r.status='confirmed' OR r."expiresAt" IS NULL OR r."expiresAt"<r."createdAt" OR r."expiresAt">${lo})
    AND (r.status='confirmed' OR o."cancelledAt" IS NULL OR o."cancelledAt"<r."createdAt" OR o."cancelledAt">${lo})
    AND CASE WHEN buffer.minutes ~ '^[0-9]{1,5}$' THEN r."endAt">${lo}-make_interval(mins => buffer.minutes::int)
      ELSE true END`;
}

export async function readStockUtilization(tx: Tx, scope: UtilizationSourceScope, stocks: StockRead[]) {
  const { tenantId, workspaceId } = scope;
  const groups = [...new Set(stocks.map(({ pool }) => pool.itemGroupId))];
  const units = await tx.rentalItemGroup.findMany({ where: { id: { in: groups }, tenantId, workspaceId, inventoryMode: "QUANTITY" },
    select: { id: true, unit: true, updatedAt: true } });
  if (units.length !== groups.length) throw new NotFoundException("当前范围内没有此数量库存型号");
  const { pickups, carrier } = await readStockPossessions(tx, scope, stocks);
  await readLedgers(tx, scope, stocks, carrier);
  const histories = new Map(stocks.map(({ pool, history }) => [poolKey(pool), history]));
  // 只补相交的预占键，仍由下方原订单范围裁定可见性。
  const tails = bounded(await tx.$queryRaw<Array<UtilizationPool & { id: string }>>(sql`
    SELECT r.id,r."itemGroupId",r."locationId" FROM ${stockWindows(stocks)}
    JOIN rental_reservations r ON r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
      AND r."itemGroupId"=requested."itemGroupId" AND r."locationId"=requested."locationId"
    ${reservationOrder}
    WHERE r."createdAt"<requested.hi AND ${reservationTail(sql`requested.lo`)} LIMIT ${maxRows + 1}`));
  const tailsByPool = new Map<string, string[]>();
  for (const tail of tails) {
    const key = poolKey(tail), ids = tailsByPool.get(key) ?? [];
    ids.push(tail.id);
    tailsByPool.set(key, ids);
  }
  // 实际逾期可跨过整个查询窗。即使计划到期在窗前，也要核对未释放份额和窗内才释放的原领取凭据。
  const reservationWindow: Prisma.RentalReservationWhereInput = { tenantId, workspaceId, OR: stocks.map(({ pool, history }) => ({
    ...pool, createdAt: { lt: new Date(history.end) }, OR: [{ endAt: { gt: new Date(history.start) } },
      { status: "FULFILLED" }, { status: "RELEASED", updatedAt: { gte: new Date(history.start) } },
      { id: { in: tailsByPool.get(poolKey(pool)) ?? [] } }]
  })) };
  const returnWindow = { tenantId, workspaceId, assetId: null, OR: stocks.map(({ pool, history }) => ({
    ...pool, receivedAt: { lt: new Date(history.end) }, bufferUntil: { gt: new Date(history.start) }
  })) };
  const visible = { tenantId, workspaceId, AND: [scope.orders] };
  const reservations = bounded(await tx.rentalReservation.findMany({ where: { ...reservationWindow, order: visible }, select: {
    itemGroupId: true, locationId: true,
    id: true, createdAt: true, startAt: true, endAt: true, expiresAt: true, quantity: true, releasedQuantity: true, status: true,
    orderLine: { select: { cancelledQuantity: true, orderId: true } }, orderId: true },
    orderBy: { id: "asc" }, take: maxRows + 1 }));
  // 仅在原事务内补获权订单的交接与两项冻结缓冲，不为每个型号带回整份规则正文。
  const ids = [...new Set(reservations.map(row => row.orderId))];
  type Booking = { id: string; cancelledAt: Date | null; actualRentalStartAt: Date | null; rule: RentalRuleConfig };
  const bookings = ids.length ? await tx.$queryRaw<Booking[]>(sql`
    SELECT id,"cancelledAt","actualRentalStartAt",jsonb_build_object('fulfillment',jsonb_build_object(
      'pickupBufferMinutes',"ruleSnapshot"#>'{fulfillment,pickupBufferMinutes}',
      'returnBufferMinutes',"ruleSnapshot"#>'{fulfillment,returnBufferMinutes}')) AS rule
    FROM rental_orders WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id IN (${join(ids)})`) : [];
  const orders = new Map(bookings.map(row => [row.id, row]));
  // 换入预占从实物交接时创建。稳定订单行上的早期取消量已经从换入件数扣除，只追到原预占。
  const cancellations = await stockCancellations(tx, scope, reservations
    .filter(row => row.orderLine.cancelledQuantity > 0 && !pickups.get(poolKey(row))!.get(row.id)?.exchange).map(row => row.id));
  for (const row of reservations) {
    const key = poolKey(row), history = histories.get(key)!, locationId = row.locationId;
    const pickup = pickups.get(key)!.get(row.id), created = row.createdAt.getTime();
    const order = orders.get(row.orderId);
    if (!order) {
      history.gap("reservation_missing", created, history.end, row.id);
      continue;
    }
    const start = pickup?.reservedStart ?? row.startAt.getTime();
    const through = Math.min(pickup?.start ?? history.end, history.end);
    const until = reservationCutoff(row.status, row.createdAt, row.expiresAt, order.cancelledAt, through);
    const change = cancellations.get(row.id), cancelled = change ? change.quantity : 0;
    if (row.orderLine.orderId !== row.orderId || row.quantity <= 0 || row.releasedQuantity < 0 || row.releasedQuantity > row.quantity
      || typeof cancelled !== "number" || !Number.isSafeInteger(cancelled) || cancelled < 0 || cancelled > row.releasedQuantity
      || change && (!change.verified || !change.at || change.at.getTime() > Math.min(history.asOf, pickup?.start ?? Infinity))
      || (pickup?.quantity ?? 0) + cancelled > row.quantity) {
      history.gap("source_conflict", created, history.end, row.id);
      continue;
    }
    const { rule } = order;
    const missingChange = row.orderLine.cancelledQuantity > 0 && !pickup?.exchange && !change;
    const kept = row.quantity - cancelled;
    if (until !== undefined && cancelled && change?.at)
      readReservationTimeline(history, change.id, locationId, cancelled, start, row.endAt.getTime(), created,
        Math.min(until, change.at.getTime()), rule);
    // 释放数同时包含起租前取消和各次真实归还。两种来源分别核对，不能用已释放量反推一次整单交接。
    const conflict = !missingChange && pickup && (pickup.returned + cancelled !== row.releasedQuantity
      || row.status !== (pickup.returned === kept ? "RELEASED" : "FULFILLED"));
    if (conflict) history.gap("source_conflict", pickup.start, history.end, row.id);
    // 预占缺证不代表已履约的份额在计划归还后空闲。实际领取不全时，准备段与交接后的缺口都要保留。
    const missingPickup = kept > 0 && (row.status === "FULFILLED" || row.status === "RELEASED") && pickup?.quantity !== kept;
    if (missingPickup) {
      // 换入件的预占晚于原单起租，缺口不能倒推到换货前的其他实物。
      const earliest = Math.max(created, pickup?.start ?? order.actualRentalStartAt?.getTime() ?? start);
      history.gap("pickup_missing", earliest, history.end, row.id);
    }
    if (until === undefined || missingChange || missingPickup || conflict || !pickup && row.releasedQuantity > cancelled) {
      missingReservation(history, row.id, start, row.endAt.getTime(), created, until ?? through, rule);
    } else if (kept) {
      readReservationTimeline(history, row.id, locationId, kept, start, row.endAt.getTime(), created, until, rule);
    }
  }
  const returns = await tx.rentalStockDisposition.findMany({ where: { ...returnWindow, order: visible },
    select: { id: true, itemGroupId: true, locationId: true, receivedAt: true, bufferUntil: true, quantity: true },
    orderBy: { id: "asc" }, take: maxRows + 1 });
  for (const row of bounded(returns)) histories.get(poolKey(row))!.add("buffer", row.id, row.locationId,
    row.receivedAt.getTime(), row.bufferUntil.getTime(), row.quantity);
  if (Object.keys(scope.orders).length) {
    // 未分配预占和异地归还未必有本池分配行。按单月原筛选与这批已获权的原件取差，只标受影响的窗口。
    await markLimitedViews(tx, stocks, sql`EXISTS (
      SELECT 1 FROM rental_reservations r ${reservationOrder}
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."itemGroupId"=p.id AND r."locationId"=p."locationId"
        AND r."createdAt"<p.hi AND (r."endAt">p.lo OR r.status='fulfilled' OR r.status='released' AND r."updatedAt">=p.lo
          OR (${reservationTail(sql`p.lo`)}))
        AND r.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(reservations.map(row => row.id))}::jsonb))
    ) OR EXISTS (
      SELECT 1 FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."assetId" IS NULL AND d."itemGroupId"=p.id AND d."locationId"=p."locationId"
        AND d."receivedAt"<p.hi AND d."bufferUntil">p.lo
        AND d.id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(returns.map(row => row.id))}::jsonb))
    )`);
  }
  return new Map(units.map(row => [row.id, row]));
}
