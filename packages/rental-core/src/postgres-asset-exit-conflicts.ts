/** 在原库存锁下读取冲突。阻断与导航分开裁定，原单无权时仅返回阻断类别。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { AssetExitConflict, AssetExitRecord } from "./asset-exit";
import { ExitBlocked, exitInvalid, exitOwnershipValid } from "./asset-exit-policy";
import { exitPhysicalEvidence, exitRegistrationAt, type AssetExitSubject } from "./postgres-asset-exit-facts";
import { utilizationExitSource } from "./postgres-asset-utilization-exit";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { ActiveReservationRow } from "./postgres-core-facts";
import { ASSET_CONTROL_READ_CODES } from "./asset-controls";
import { COMPOSITION_READ_CODES, compositionMemberPeak } from "./fixed-compositions";
import { ASSET_CONTROL_UNRELEASED_END } from "./asset-control-policy";
import { reservedQuantityPeriods } from "./occupancy";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { readAssetControls } from "./postgres-asset-control-read";
import { endedExitReservations, linkedExitOrders, uncoveredLotPickups } from "./postgres-asset-exit-orders";
import { postgresUtc } from "./postgres-utc";
import { partnerExitPermitted } from "./postgres-partner-custody";

export interface ExitConflictReads<Tx extends RentalCoreFactTransaction> {
  reservations(tenantId: string, tx: Tx): Promise<ActiveReservationRow[]>;
  orderWhere(): Prisma.RentalOrderWhereInput;
  workWhere(): Prisma.RentalWorkOrderWhereInput;
  dispositionWhere(): Prisma.RentalStockDispositionWhereInput;
  compositionAccess(tx: Tx, tenantId: string, id: string): Promise<boolean>;
}
interface Access {
  canReadTransfers: boolean;
  has(codes: readonly string[]): boolean;
  includes(locationId: string): boolean;
}
type ConflictCode = AssetExitConflict["code"];
const conflictLabels: Record<ConflictCode, string> = {
  source_changed: "原资产或批次依据已变化", ownership: "权属、授权或币种待核", expired: "审批已过期", quantity: "数量不足",
  in_use: "仍在使用", reservation: "存在预约占用", handover: "交接未完成", work_order: "养护未结束", control: "存在管控",
  in_transit: "调拨在途", deposit: "保证金待核", composition: "固定组合占用", disposition: "归还处置未完成", exited: "原对象已结束"
};

/** 补录冲突具备时点性。收据只保留原因，原业务引用须随当前详情重新授权。 */
export function exitConflict(conflicts: AssetExitConflict[], handover: boolean) {
  const codes = [...new Set(conflicts.map(row => row.code))].sort();
  const reasons = codes.map(code => conflictLabels[code]);
  const when = handover ? "实际交接时点至今" : "审批复核时";
  return new ExitBlocked(`${when}存在冲突（${reasons.join("、")}），请核对原业务和办理时点`, codes);
}

/** 补录时从锁内在手减隔离的余额逆推。另一批的交接可能早于补货而晚于补货登记，
 * 须将原减量移到实际交接时刻。同一时刻的增减合计一次，原流水的预占限制仍单独核对。 */
async function lotCapacityHistory(tx: RentalCoreFactTransaction, record: AssetExitRecord, since: Date, remaining: number) {
  const { tenantId, workspaceId, fields: { quantity, target }, source: { itemGroupId } } = record;
  const at = postgresUtc(since);
  const movements = await tx.$queryRaw<Array<{ effective: Date; delta: bigint; verified: boolean; shortfall: boolean }>>(sql`
    WITH posted AS (
      SELECT id, "createdAt", "idempotencyKey" LIKE 'asset-exit:%' AS disposal,
        "quantityDelta"::bigint-"maintenanceDelta" AS delta,
        "onHandBefore"::bigint-"maintenanceQuantity"+"maintenanceDelta"-"reservedQuantity" AS before_free,
        "onHandAfter"::bigint-"maintenanceQuantity"-"reservedQuantity" AS after_free
      FROM rental_stock_ledger_entries
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "itemGroupId"=${itemGroupId}
        AND "locationId"=${target.locationId} AND "createdAt">${at}
    ), handed AS (
      SELECT p.id, d."handedOverAt", x.id IS NOT NULL AND ${exitPhysicalEvidence("lot")} AS verified
      ${utilizationExitSource} JOIN posted p ON p.id=d."stockLedgerEntryId"
      WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
    ), movements AS (
      SELECT p.*, coalesce(h."handedOverAt",p."createdAt") AS effective,
        CASE WHEN p.disposal THEN h.verified IS TRUE ELSE h.id IS NULL END AS verified
      FROM posted p LEFT JOIN handed h ON h.id=p.id
    ) SELECT effective, SUM(delta)::bigint AS delta, BOOL_AND(verified) AS verified,
        BOOL_OR(before_free<${quantity} OR after_free<${quantity}) AS shortfall
      FROM movements GROUP BY effective ORDER BY effective DESC`);
  const reductions: ReturnType<typeof reservedQuantityPeriods> = [];
  let lostCapacity = 0, shortfall = false;
  for (const [index, row] of movements.entries()) {
    if (!row.verified) throw exitInvalid();
    if (row.shortfall) shortfall = true;
    if (row.effective <= since) continue;
    lostCapacity += Number(row.delta);
    if (!Number.isSafeInteger(lostCapacity)) throw exitInvalid();
    if (lostCapacity <= 0) continue;
    if (lostCapacity > remaining) shortfall = true;
    // 只把当时比现在少的容量叠加到同一时段的原预约。纯实物缺口单列，不能错指成预约。
    const earlier = movements[index + 1]?.effective;
    reductions.push({ startAt: earlier && earlier > since ? earlier.toISOString() : since.toISOString(),
      endAt: row.effective.toISOString(), quantity: Math.min(remaining, lostCapacity) });
  }
  return { shortfall, reductions, remainingAtHandover: remaining - lostCapacity };
}

export async function inspectExitConflicts<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: ExitConflictReads<Tx>,
  record: AssetExitRecord, subject: AssetExitSubject, access: Access, at: string, lockOrders: boolean): Promise<AssetExitConflict[]> {
  const { tenantId, workspaceId, fields, source } = record;
  const { target, quantity } = fields;
  const { id, kind, locationId } = target;
  const { itemGroupId } = source;
  const current = subject.source;
  const result = new Map<string, AssetExitConflict>();
  const add = (code: ConflictCode, resource: AssetExitConflict["resource"] = null, sourceId: string | null = null) => {
    result.set(`${code}:${sourceId ?? ""}`, { code, resource: sourceId ? resource : null, sourceId });
  };
  if (!isDeepStrictEqual(current.target, target) || current.itemGroupId !== itemGroupId
    || current.label !== source.label || current.unit !== source.unit || current.ownerKind !== source.ownerKind || current.ownerName !== source.ownerName
    || current.sourceReference !== source.sourceReference || !isDeepStrictEqual(current.acquisitionSources, source.acquisitionSources)
    || current.requiresOwnerAuthorization !== source.requiresOwnerAuthorization || current.quantity !== source.quantity
    || current.exitedQuantity !== source.exitedQuantity || current.remainingQuantity !== source.remainingQuantity
    || current.currency !== source.currency || current.effectiveFrom !== source.effectiveFrom || Date.parse(current.effectiveFrom) > Date.parse(at))
    add("source_changed");
  if (subject.ended) add("exited");
  if (quantity > current.remainingQuantity) add("quantity");
  if (!subject.ownershipKnown || !exitOwnershipValid(current, fields) || !await partnerExitPermitted(tx, record, at)) add("ownership");
  if (record.approval && Date.now() >= Date.parse(record.approval.validUntil)) add("expired");
  const since = new Date(at);
  if (kind === "asset") {
    // 原接收重挂同类凭证时，经营档案修订可能不变。
    if (record.approval && subject.registrationId) {
      const basis = await exitRegistrationAt(tx, record, id, subject.registrationId, new Date(record.approval.approvedAt));
      if (basis.changed) add("source_changed");
    }
    // 审批后可能已签收到另一店并再次发运。即使地点变化，仍应给有权者提供在途原件入口。
    const transfers = await readAssetTransfers(tx, tenantId, workspaceId, [id], !lockOrders, since);
    for (const transfer of transfers) {
      if (transfer.endedAt && Date.parse(transfer.endedAt) <= since.getTime()) continue;
      add("in_transit", "transfer", access.canReadTransfers
        && access.includes(transfer.fromLocationId) && access.includes(transfer.toLocationId) ? transfer.id : null);
    }
  }
  if (current.target.locationId !== locationId || current.itemGroupId !== itemGroupId) return [...result.values()];

  const scope = { tenantId, workspaceId };
  // 型号的计量单位和库存模式也在交接事务锁定，尤其不能将后改为耗材的型号按原批次扣减。
  const mode = kind === "lot" ? "quantity" : "serialized";
  const groups = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_item_groups
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND id=${itemGroupId}
      AND "inventoryMode"::text=${mode} AND unit=${source.unit} ${lockOrders ? sql`FOR UPDATE` : sql``}`);
  if (groups.length !== 1) {
    add("source_changed");
    return [...result.values()];
  }
  // 先拒绝正在办理的原单，再读预占及分批归还后的余量，避免使用取锁前的占用。
  const linkedOrders = await linkedExitOrders(tx, record, since, lockOrders);
  const resource = kind === "asset" ? { assetId: id } : { assetId: null, itemGroupId, locationId };
  // 补录以实际交接为起点。交接后才结束的养护、归还隔离、调拨等同样与终止事实重叠。
  const works = await tx.rentalWorkOrder.findMany({ where: { ...scope, ...resource, OR: [
    { status: { notIn: ["completed", "cancelled", "rejected"] } },
    { reviewedAt: { gt: since } }, { startedAt: { gt: since } }, { startedAt: { not: null }, updatedAt: { gt: since } }
  ] },
    select: { id: true }, take: 201 });
  const dispositions = await tx.rentalStockDisposition.findMany({ where: { ...scope, ...resource, OR: [
    { status: { notIn: ["restored", "written_off"] } }, { receivedAt: { gt: since } }, { restoredAt: { gt: since } },
    { status: "written_off", updatedAt: { gt: since } }
  ] },
    select: { id: true }, take: 201 });
  const workIds = works.length && access.has(["rental-core:maintenance:view"]) ? await tx.rentalWorkOrder.findMany({
    where: { ...scope, id: { in: works.map(row => row.id) }, AND: [reads.workWhere()] }, select: { id: true } }) : [];
  const dispositionIds = dispositions.length && access.has(["rental-core:maintenance:view", "rental-core:asset:view", "rental-core:asset:manage"])
    ? await tx.rentalStockDisposition.findMany({ where: { ...scope, id: { in: dispositions.map(row => row.id) }, AND: [reads.dispositionWhere()] },
        select: { id: true } }) : [];
  for (const row of works) add("work_order", "work_order", workIds.some(work => work.id === row.id) ? row.id : null);
  for (const row of dispositions) add("disposition", "disposition", dispositionIds.some(d => d.id === row.id) ? row.id : null);

  const members = await tx.$queryRaw<Array<{ compositionId: string; quantity: number; effectiveFrom: Date; effectiveTo: Date | null }>>(sql`
    SELECT "compositionId", quantity, "effectiveFrom", "effectiveTo"
    FROM rental_fixed_composition_members WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND kind=${kind}
      AND "memberId"=${id} AND ("effectiveTo" IS NULL OR "effectiveTo">${postgresUtc(since)}) LIMIT 201`);
  const peak = compositionMemberPeak(members.map(row => ({ quantity: row.quantity, effectiveFrom: row.effectiveFrom.toISOString(),
    effectiveTo: row.effectiveTo?.toISOString() ?? null })), at);
  if (members.length > 200 || peak > current.remainingQuantity - quantity) {
    for (const compositionId of new Set(members.map(member => member.compositionId))) {
      let visible = false;
      if (access.has(COMPOSITION_READ_CODES)) {
        try { visible = await reads.compositionAccess(tx, tenantId, compositionId); }
        catch (error) { if (!(error instanceof ForbiddenException || error instanceof NotFoundException)) throw error; }
      }
      add("composition", "composition", visible ? compositionId : null);
    }
  }

  const orderConflicts = new Map<string, Set<ConflictCode>>();
  const blockOrder = (orderId: string, code: ConflictCode) => {
    const reasons = orderConflicts.get(orderId) ?? new Set<ConflictCode>();
    reasons.add(code);
    orderConflicts.set(orderId, reasons);
  };
  // 目标单件已从剩余容量扣除，其管控与在途直接查原件，其余单件的限制仍计入占用峰值。
  const observedAt = new Date();
  const reservations = (await reads.reservations(tenantId, tx)).filter(row => row.itemGroupId === itemGroupId
    && row.locationId === locationId && row.quantity > 0 && Date.parse(row.endAt) > since.getTime()
    && !(kind === "asset" && row.source === "asset_control" && row.assetIds?.includes(id)));
  // 只返回与不足区间相交的预约。前后两笔共用同一份容量时，不应把另一笔也指作冲突。
  const checkCapacity = (rows: ActiveReservationRow[], remaining: number, reductions: ReturnType<typeof reservedQuantityPeriods> = []) => {
    const shortages = reservedQuantityPeriods([...rows, ...reductions], at, ASSET_CONTROL_UNRELEASED_END)
      .filter(period => period.quantity > remaining);
    if (!shortages.length) return;
    add("reservation");
    let index = 0;
    for (const row of rows.sort((left, right) => Date.parse(left.startAt) - Date.parse(right.startAt))) {
      while (index < shortages.length && Date.parse(shortages[index].endAt) <= Date.parse(row.startAt)) index++;
      if (index === shortages.length) break;
      if (row.orderId && Date.parse(row.endAt) > Date.parse(shortages[index].startAt)) blockOrder(row.orderId, "reservation");
    }
  };
  const checkReservations = async (remaining: number, remainingAtHandover: number,
    reductions: ReturnType<typeof reservedQuantityPeriods> = []) => {
    if (!lockOrders) return checkCapacity(reservations, remaining);
    const ended = await endedExitReservations(tx, record, since, observedAt, remainingAtHandover < remaining);
    for (const orderId of ended.unverified) blockOrder(orderId, "source_changed");
    checkCapacity([...reservations, ...ended.reservations], remaining, reductions);
    if (ended.atHandover.length) checkCapacity(ended.atHandover, remainingAtHandover);
  };
  if (kind === "asset") {
    const assets = await tx.rentalAsset.findMany({ where: { ...scope, locationId, itemGroupId }, select: { id: true, status: true, createdAt: true } });
    const asset = assets.find(row => row.id === id);
    if (!asset) throw new ConflictException("原单件位置已变化");
    if (asset.status === "RENTED") add("in_use");
    if (asset.status === "RESERVED") add("reservation");
    if (asset.status === "INSPECTION") add("handover");
    if (asset.status === "MAINTENANCE" && !works.length && !dispositions.length) add("work_order");
    const controls = await readAssetControls(tx, tenantId, workspaceId, [id], !lockOrders);
    for (const control of controls) {
      if (control.status === "cancelled" || control.endedAt && Date.parse(control.endedAt) <= since.getTime()) continue;
      add("control", "control", access.has(ASSET_CONTROL_READ_CODES) && access.includes(control.locationId) ? control.id : null);
    }
    if (lockOrders) {
      const later = await tx.rentalAssetStatusHistory.findMany({ where: { ...scope, assetId: id, createdAt: { gt: since } },
        select: { source: true, sourceId: true }, take: 201 });
      for (const event of later) {
        if (event.source === "order" && event.sourceId) blockOrder(event.sourceId, "handover");
        else add("source_changed");
      }
    }
    const allocations = await tx.rentalAllocation.findMany({ where: { assetId: id, order: scope,
      status: { in: ["pre_assigned", "locked", "allocated", "picked_up"] } }, select: { orderId: true, status: true } });
    for (const allocation of allocations) blockOrder(allocation.orderId, allocation.status === "picked_up" ? "in_use" : "reservation");
    const remaining = assets.filter(row => row.id !== id && !["MAINTENANCE", "DISABLED"].includes(row.status));
    await checkReservations(remaining.length, remaining.filter(row => row.createdAt <= since).length);
    for (const row of reservations) if (row.orderId && row.assetIds?.includes(id)) blockOrder(row.orderId, "reservation");
  } else {
    for (const allocation of await uncoveredLotPickups(tx, record, true))
      blockOrder(allocation.orderId, allocation.pickedUp ? "in_use" : "reservation");
    const balance = await tx.rentalStockBalance.findFirst({ where: { ...scope, itemGroupId, locationId },
      select: { onHandQuantity: true, maintenanceQuantity: true, reservedQuantity: true } });
    if (!balance || quantity > balance.onHandQuantity - balance.maintenanceQuantity) add("quantity");
    else {
      const remaining = balance.onHandQuantity - quantity - balance.maintenanceQuantity;
      const history = lockOrders ? await lotCapacityHistory(tx, record, since, remaining) : undefined;
      if (history?.shortfall) add("quantity");
      if (remaining < balance.reservedQuantity) add("reservation");
      await checkReservations(remaining, history?.remainingAtHandover ?? remaining, history?.reductions);
    }
  }

  for (const order of linkedOrders) {
    if (order.deposit) blockOrder(order.id, "deposit");
    if (order.handover) blockOrder(order.id, "handover");
  }
  const visibleOrders = orderConflicts.size && access.has(["rental-os:order:view"]) ? await tx.rentalOrder.findMany({
    where: { ...scope, id: { in: [...orderConflicts.keys()] }, AND: [reads.orderWhere()] },
    select: { id: true, fulfillmentLocationId: true, returnLocationId: true } }) : [];
  const visible = new Set(visibleOrders.filter(row => access.includes(row.fulfillmentLocationId)
    && (!row.returnLocationId || access.includes(row.returnLocationId))).map(row => row.id));
  for (const [orderId, codes] of orderConflicts) for (const code of codes) add(code, "order", visible.has(orderId) ? orderId : null);
  const conflicts = [...result.values()];
  const linked = new Set(conflicts.filter(row => row.sourceId).map(row => row.code));
  return conflicts.filter(row => row.sourceId || !linked.has(row.code));
}
