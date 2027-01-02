/** 本人候补原单的当前履约投影。只读原交付、分批归还和仓库实收，不从计划时刻、配货或结算推定取还。
 * 调用方先核完整候补成交来源；此处仍按原客户、租户和空间读取，不提供写入或恢复许可。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { orderChangeReceipt } from "./postgres-order-change-receipt";
import { z } from "zod";
import { allocationPickupReceiptSchema } from "./allocation-pickup-evidence";
import { returnBatchKey } from "./postgres-asset-possession";
import { requestFingerprint } from "./postgres-idempotency";
import { readWaitCancellations, readWaitReductions } from "./postgres-waitlist-conversions";
import { RENTAL_SERVICE_EXECUTION_STATUSES } from "./contracts";
import { occurrenceIdOf, serviceReservationKey } from "./service-occurrence";
import { waitId } from "./waitlist-validation";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { RentalOriginalServiceProgress, WaitlistOrderProgress } from "./waitlist";

// 归还批次可为业务原文，属于实收去重键的一部分，不按系统 ID 裁剪或重写。
const returned = z.object({ batchId: returnBatchKey, returnedAt: z.string().datetime({ offset: true }),
  sourceAllocationId: waitId, orderLineId: waitId, quantity: z.number().int().positive().safe() }).strict();
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const instant = (value: Date | null) => value && Number.isFinite(value.getTime()) ? value.toISOString() : undefined;
const limit = 400;

const positive = z.number().int().positive().safe();
const at = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const service = z.object({ workspaceId: waitId, serviceId: waitId, serviceLocationId: waitId,
  serviceVersion: z.string().min(1), termsVersion: z.string().min(1), quantity: positive,
  scheduledStartAt: at, scheduledEndAt: at, requiresCapacity: z.boolean(), capacityQuantity: positive });
const occurrence = service.extend({ occurrenceId: z.string().min(1), origin: z.literal("order"), reservationKey: z.string().optional(),
  executionStatus: z.enum(RENTAL_SERVICE_EXECUTION_STATUSES), executedQuantity: z.number().int().nonnegative().safe(),
  cancelledQuantity: positive.optional(), actualStartAt: at.optional(), actualEndAt: at.optional(),
  executionSegments: z.array(z.object({ quantity: positive, actualStartAt: at.optional(), actualEndAt: at })).max(limit) });

function validExecution(row: z.output<typeof occurrence>, createdAt: number, cutoff: number) {
  const { executionStatus: status, executedQuantity: done, executionSegments: segments } = row;
  const start = row.actualStartAt ? Date.parse(row.actualStartAt) : undefined;
  const end = row.actualEndAt ? Date.parse(row.actualEndAt) : undefined;
  if (start !== undefined && (start < createdAt || start > cutoff)
    || end !== undefined && (end < (start ?? createdAt) || end > cutoff)
    || done > row.quantity || (done === row.quantity) !== (status === "completed")
    || (status === "not_started" || status === "no_show") && (start !== undefined || done > 0)
    || (status === "in_progress" || done > 0) && start === undefined
    || (status === "not_started" || status === "in_progress") !== (end === undefined)) return false;
  let total = 0;
  for (const segment of segments) {
    const from = segment.actualStartAt ? Date.parse(segment.actualStartAt) : start;
    const through = Date.parse(segment.actualEndAt);
    if (from === undefined || from < (start ?? createdAt) || through < from || through > (end ?? cutoff)) return false;
    total += segment.quantity;
  }
  return total === done && (status !== "completed" || segments.at(-1)?.actualEndAt === row.actualEndAt);
}

type OriginalOccurrence = z.output<typeof occurrence>;
type ServiceReduction = { sequence: number; appliedAt: string; quantity: number };
/** 预留状态不推定已执行。开始后失败即使没有完成份数也会耗用容量；未开始则沿原释放/超时处理。 */
function reservationMatches(row: OriginalOccurrence, reserve: {
  status: string; usedAt: Date | null; releasedAt: Date | null; confirmedAt: Date | null; expiresAt: Date | null;
  releaseReason: string | null;
}, cutoff: number, originalExpiry: Date | undefined) {
  const { status, usedAt, releasedAt, confirmedAt, expiresAt } = reserve;
  if (confirmedAt && confirmedAt.getTime() > cutoff) return false;
  if (row.executionStatus === "in_progress") return status === "confirmed" && !!confirmedAt && !usedAt && !releasedAt;
  if (row.executionStatus === "not_started" && (status === "reserved" || status === "confirmed"))
    return (status === "confirmed") === !!confirmedAt && !usedAt && !releasedAt;
  if (row.executedQuantity > 0 || row.executionStatus === "failed" && row.actualStartAt) {
    return status === "used" && !!confirmedAt && !releasedAt && !!row.actualEndAt && usedAt?.getTime() === Date.parse(row.actualEndAt);
  }
  if (usedAt || !releasedAt || releasedAt.getTime() > cutoff) return false;
  if (status === "expired") {
    // releaseExpired 清空 expiresAt，之后整单取消不会再释放这条预留。核对原超时释放，
    // 不能拿后来的撤单时间或今天的保留分钟数倒填软预留期限。
    const deadline = expiresAt ?? originalExpiry;
    return !confirmedAt && !row.actualStartAt && !row.executedQuantity && reserve.releaseReason === "reservation_timeout"
      && !!deadline && deadline < releasedAt && (!originalExpiry || deadline.getTime() === originalExpiry.getTime())
      && (row.executionStatus === "not_started" || !!row.actualEndAt && releasedAt.getTime() <= Date.parse(row.actualEndAt));
  }
  return status === "released" && !!row.actualEndAt && releasedAt.getTime() === Date.parse(row.actualEndAt);
}
/** 取货前核减只取原变更和同号成功收据。整项取消保留终态和原数量，不是一次部分减量。 */
async function serviceReductions(tx: WaitTx, { tenantId, workspaceId }: WaitScope, orderId: string, quoteId: string, customerId: string,
  rows: OriginalOccurrence[], createdAt: Date, cutoff: number) {
  const result = new Map<string, ServiceReduction[]>();
  const reduced = new Map(rows.filter(row => row.cancelledQuantity).map(row => [row.occurrenceId,row]));
  if (!reduced.size) return result;
  const changes = await tx.$queryRaw<Array<{sequence: number; appliedAt: Date | null; valid: boolean | null;
    items: unknown; before: unknown; after: unknown}>>(sql`
    SELECT c.sequence,c."appliedAt",c.request->'serviceItems' AS items,
      c."beforeSnapshot"->'serviceSnapshots' AS before,c."afterSnapshot"->'serviceSnapshots' AS after,
      ${orderChangeReceipt(sql`r.response`,customerId,quoteId)} AS valid
    FROM rental_order_changes c LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=c."tenantId" AND r."workspaceId"=c."workspaceId"
      AND r."orderId"=c."orderId" AND r."idempotencyKey"=c."idempotencyKey" AND r.action='order.change.partial-cancel' AND r.status='succeeded'
    WHERE c."tenantId"=${tenantId} AND c."workspaceId"=${workspaceId} AND c."orderId"=${orderId}
      AND c.status='applied' AND c.type='service_cancel' ORDER BY c.sequence LIMIT ${limit+1}`);
  if (changes.length > limit) return result;
  const applied = new Map<string,number>();
  const items = z.array(z.object({ occurrenceId:z.string().min(1), quantity:positive })).min(1).max(limit);
  const quantity = items.element.extend({serviceId:waitId, cancelledQuantity:positive.optional(), reservationKey:z.string().optional(),
    executionStatus:z.enum(RENTAL_SERVICE_EXECUTION_STATUSES)});
  const quantities = z.array(quantity).min(1).max(limit);
  for (const change of changes) {
    const selections = items.safeParse(change.items).data;
    const before = quantities.safeParse(change.before).data, after = quantities.safeParse(change.after).data;
    if (!change.valid || !Number.isSafeInteger(change.sequence) || change.sequence < 1
      || !change.appliedAt || change.appliedAt < createdAt || change.appliedAt.getTime()>cutoff
      || !selections || !before || !after || before.length!==selections.length || after.length!==selections.length
      || new Set(selections.map(item => item.occurrenceId)).size!==selections.length) return;
    // 前快照按选择顺序，后快照按订单顺序。只能按原发生项对读，不能按数组下标或同名服务拼接。
    const prior = new Map(before.map(row => [row.occurrenceId,row])), next = new Map(after.map(row => [row.occurrenceId,row]));
    if (prior.size !== selections.length || next.size !== selections.length) return;
    for (const item of selections) {
      const id = item.occurrenceId, row = reduced.get(id);
      const from = prior.get(id), to = next.get(id);
      if (!from || !to) return;
      if (!row) continue;
      const previous = applied.get(id) ?? 0;
      if ([from,to].some(s => s.serviceId!==row.serviceId || s.reservationKey!==row.reservationKey)
        || from.executionStatus!=="not_started" || (from.cancelledQuantity ?? 0)!==previous
        || from.quantity+previous!==row.quantity+(row.cancelledQuantity ?? 0)) return;
      if (item.quantity===from.quantity && to.executionStatus==="cancelled" && row.executionStatus==="cancelled"
        && to.quantity===from.quantity && to.cancelledQuantity===from.cancelledQuantity) continue;
      if (to.executionStatus!=="not_started" || to.quantity+item.quantity!==from.quantity
        || to.cancelledQuantity!==previous+item.quantity) return;
      applied.set(id,previous+item.quantity);
      const history = result.get(id) ?? [];
      history.push({ sequence:change.sequence, appliedAt:change.appliedAt.toISOString(), quantity:item.quantity });
      result.set(id,history);
    }
  }
  for (const [id,row] of reduced) if (applied.get(id)!==row.cancelledQuantity) result.delete(id);
  return result;
}

/** 按首次建单的真实序号、版本和预留键一一对读。缺老快照、重复发生项和无执行段的完成状态均待核。 */
async function originalServices(tx: WaitTx, { tenantId, workspaceId }: WaitScope, customerId: string, orderId: string, orderKey: string,
  order: { quoteId: string; serviceSnapshots: unknown; createdAt: Date }, cutoff: number): Promise<RentalOriginalServiceProgress> {
  const result: RentalOriginalServiceProgress = { items: [], evidenceComplete: false };
  const quote = await tx.rentalQuote.findFirst({ where: { tenantId, workspaceId, id: order.quoteId, consumedOrderId: orderId },
    select: { serviceSnapshots: true } });
  const basis = z.array(service).max(50).safeParse(quote?.serviceSnapshots);
  if (!basis.success || !orderKey) return result;
  const snapshots = order.serviceSnapshots ?? [];
  if (!Array.isArray(snapshots) || snapshots.length > limit) return result;
  const ids = new Set<string>();
  for (const item of snapshots) {
    if (!isObject(item) || typeof item.occurrenceId !== "string" || !item.occurrenceId || ids.has(item.occurrenceId)
      || (item.origin !== "order" && item.origin !== "extension" && item.origin !== "exchange")) return result;
    ids.add(item.occurrenceId);
  }
  const initial = snapshots.filter(item => item.origin === "order");
  const rows = z.array(occurrence).max(50).safeParse(initial);
  if (!rows.success || rows.data.length !== basis.data.length) return result;
  const reductions = await serviceReductions(tx,{tenantId,workspaceId},orderId,order.quoteId,customerId,rows.data,order.createdAt,cutoff);
  const keys = basis.data.filter(item => item.requiresCapacity).map(item => serviceReservationKey(orderKey, item));
  if (new Set(keys).size !== keys.length) return result;
  const reservations = keys.length ? await tx.rentalServiceReservation.findMany({
    where: { tenantId, workspaceId, orderId, idempotencyKey: { in: keys } },
    select: { id: true, idempotencyKey: true, serviceId: true, capacityId: true, quantity: true, status: true,
      // 有预留历史的窗口不允许换服务、地点或时段。只取其固定身份，不以今天的启停和余额判历史履约。
      capacity: { select: { serviceId: true, locationId: true, windowStart: true, windowEnd: true } },
      usedAt: true, releasedAt: true, confirmedAt: true, expiresAt: true, releaseReason: true }
  }) : [];
  // 与 reserveForOrder 共用首次建单各实物预占中最早的截止。只有已过期的服务需要这份旁证，
  // 整单只读一次；不使用后来换货的新增预占，也不把纯服务单的默认时长当作历史凭据。
  const initialExpiry = reservations.some(r => r.status === "expired") ? await tx.rentalReservation.findFirst({
    where: { tenantId, workspaceId, orderId, createdAt: order.createdAt, status: { in: ["SOFT", "CANCELLED"] }, expiresAt: { not: null } },
    orderBy: { expiresAt: "asc" }, select: { expiresAt: true }
  }) : null;
  const originalExpiry = initialExpiry?.expiresAt && initialExpiry.expiresAt > order.createdAt ? initialExpiry.expiresAt : undefined;
  const holders = new Map(reservations.map(r => [r.idempotencyKey, r]));
  // 每次取货前减量释放旧预留的一部分，幂等键带原预留号和独立流水号。按多重集核对，
  // 同毫秒、同数量也须一笔变更对应一笔释放；执行后终止的无后缀流水另核。
  const earlyReleases = rows.data.some(row => row.requiresCapacity && row.cancelledQuantity)
    ? await tx.rentalServiceReservation.findMany({ where: { tenantId,workspaceId,orderId,status:"released",
        releaseReason:"order_change_service_partial_cancel", idempotencyKey:{startsWith:"partial-release:"} },
      select: { idempotencyKey:true,serviceId:true,capacityId:true,quantity:true,releasedAt:true },take:limit+1 }) : [];
  // 已部分执行后终止，原预留缩量转为 used；只认同一发生项在这次终止中释放的余量。
  // 取货前的减量有独立原单变更，不能混入这次释放或借用另一时段的同名服务。
  const splitKeys = rows.data.flatMap(row => {
    const reserve = row.reservationKey && holders.get(row.reservationKey);
    return reserve && reserve.status === "used" && row.executedQuantity > 0 && row.executedQuantity < row.quantity
      ? ["partial-release:" + reserve.id] : [];
  });
  const releases = splitKeys.length ? await tx.rentalServiceReservation.findMany({
    where: { tenantId, workspaceId, orderId, idempotencyKey: { in: splitKeys }, status: "released" },
    select: { idempotencyKey: true, serviceId: true, capacityId: true, quantity: true, releasedAt: true }
  }) : [];
  const released = new Map(releases.map(r => [r.idempotencyKey,r]));
  result.evidenceComplete = true;
  for (const [index, source] of basis.data.entries()) {
    const row = rows.data[index];
    const { serviceId, serviceLocationId, scheduledStartAt, scheduledEndAt } = source;
    const { occurrenceId, quantity, executionStatus, executedQuantity, executionSegments } = row;
    const key = source.requiresCapacity ? serviceReservationKey(orderKey, source) : undefined;
    const reserve = key && holders.get(key);
    const terminal = executionStatus !== "not_started" && executionStatus !== "in_progress";
    const split = reserve && released.get("partial-release:" + reserve.id);
    const history = reductions?.get(occurrenceId);
    if (row.cancelledQuantity && !history) { result.evidenceComplete = false; continue; }
    if (history && reserve) {
      const prefix = "partial-release:" + reserve.id + ":";
      const actual = earlyReleases.filter(r => r.idempotencyKey.startsWith(prefix) && r.idempotencyKey.length>prefix.length);
      if (earlyReleases.length>limit || actual.length!==history.length
        || actual.some(r => r.serviceId!==serviceId || r.capacityId!==reserve.capacityId || !r.releasedAt)
        || requestFingerprint(actual.map(r => [r.releasedAt?.toISOString(),r.quantity]).sort())
          !== requestFingerprint(history.map(r => [r.appliedAt,r.quantity]).sort())) {
        result.evidenceComplete = false; continue;
      }
    }
    if (source.workspaceId !== workspaceId || row.workspaceId !== workspaceId || row.serviceId !== serviceId
      || row.serviceVersion !== source.serviceVersion || row.termsVersion !== source.termsVersion
      || row.serviceLocationId !== serviceLocationId || row.scheduledStartAt !== scheduledStartAt || row.scheduledEndAt !== scheduledEndAt
      || Date.parse(scheduledStartAt) >= Date.parse(scheduledEndAt) || occurrenceId !== occurrenceIdOf("order", orderId, serviceId, index)
      || quantity + (row.cancelledQuantity ?? 0) !== source.quantity || row.requiresCapacity !== source.requiresCapacity
      || row.reservationKey !== key || key && (!reserve || reserve.serviceId !== serviceId
        || reserve.capacity.serviceId !== serviceId || reserve.capacity.locationId !== serviceLocationId
        || reserve.capacity.windowStart.getTime() > Date.parse(scheduledStartAt)
        || reserve.capacity.windowEnd.getTime() < Date.parse(scheduledEndAt)
        || row.capacityQuantity + (row.cancelledQuantity ?? 0) !== source.capacityQuantity
        || reserve.quantity !== (terminal && executedQuantity > 0 ? executedQuantity : row.capacityQuantity)
        || !reservationMatches(row,reserve,cutoff,originalExpiry)
        || terminal && executedQuantity > 0 && executedQuantity < quantity && (!split || split.serviceId !== serviceId
          || split.capacityId !== reserve.capacityId || split.releasedAt?.getTime() !== reserve.usedAt?.getTime()
          || reserve.quantity + split.quantity !== row.capacityQuantity))
      || !validExecution(row, order.createdAt.getTime(), cutoff)) {
      result.evidenceComplete = false;
      continue;
    }
    result.items.push({ occurrenceId, serviceId, serviceLocationId, scheduledStartAt, scheduledEndAt,
      quotedQuantity: source.quantity, quantity, executionStatus, executedQuantity, reductions: history ?? [],
      segments: executionSegments.map(({ quantity, actualEndAt }) => ({ quantity, actualEndAt })) });
  }
  return result;
}

export async function waitOrderProgress(tx: WaitTx, actor: WaitActor, orderId: string, orderKey: string): Promise<WaitlistOrderProgress> {
  if (!actor.client) throw new ForbiddenException("原单履约仅供本人读取");
  const result = await orderHandovers(tx, actor, actor.actorId, orderId, orderKey);
  // 成交数量和已生效的撤行分别核对，后续归还不能代替原撤行记录。
  const changes = await readWaitReductions(tx, actor, [orderId], new Date(result.observedAt));
  if (changes) result.reductions = changes.get(orderId) ?? [];
  else {
    result.evidenceComplete = false;
    for (const part of result.pickups) delete part.pendingReturnQuantity;
  }
  return result;
}

type Consumption=NonNullable<WaitlistOrderProgress["consumptions"]>[number];
// consumeStockForOrder 按同单型号和地点合并扣减，旧出库不写 sourceOrderId。
// 反核原幂等键、完整请求与数量守恒，不能把同型号另一行、养护领用或今天的库存模式作为历史凭据。
async function consumedStock(tx:WaitTx,{tenantId,workspaceId}:WaitScope,orderId:string,
  pools:ReadonlyMap<string,{itemGroupId:string;locationId:string;quantity:number}>) {
  const operationId="consume:"+orderId;
  // 按原操作读取整笔出库。若只按现存分配的键过滤，丢掉一个型号的全部分配后仍会误报齐全。
  const rows=await tx.rentalStockLedgerEntry.findMany({where:{tenantId,workspaceId,operationId,entryKind:"out"},take:pools.size+1,
    select:{idempotencyKey:true,requestFingerprint:true,operationType:true,sourceOrderId:true,itemGroupId:true,locationId:true,
      quantityDelta:true,onHandBefore:true,onHandAfter:true,maintenanceDelta:true}});
  return rows.length===pools.size && rows.every(row=>{
    const pool=pools.get(row.idempotencyKey);
    if (!pool || row.operationType!=="consume" || row.sourceOrderId!==null && row.sourceOrderId!==orderId
      || pool.itemGroupId!==row.itemGroupId || pool.locationId!==row.locationId || pool.quantity!==-row.quantityDelta
      || row.maintenanceDelta!==0 || row.onHandAfter<0 || row.onHandBefore-row.onHandAfter!==pool.quantity) return false;
    // 保留原仓储的字段顺序，这不是按字段名排序的业务操作摘要。
    const {itemGroupId,locationId,quantity}=pool;
    return row.requestFingerprint===createHash("sha256").update(JSON.stringify({operationId,itemGroupId,locationId,quantity})).digest("hex");
  });
}

/** 只在候补本人或周期协议已核客户、订单和范围后，在同一读快照内调用。没有任何写入或跨域授权。 */
export async function orderHandovers(tx:WaitTx,{ tenantId, workspaceId }:WaitScope,customerId:string,orderId:string,
  orderKey:string, observedAt?:Date):Promise<WaitlistOrderProgress> {
  const order = await tx.rentalOrder.findFirst({ where: { id: orderId, tenantId, workspaceId, customerId }, select: {
    orderNo: true, status: true, startAt: true, endAt: true, effectiveEndAt: true, fulfillmentMode: true, createdAt: true, updatedAt: true,
    quoteId: true, serviceSnapshots: true,
    actualRentalStartAt: true, carrierRentalDueAt: true, cancelledAt: true, completedAt: true,
    allocations: { take: limit + 1, orderBy: { id: "asc" }, select: {
      id: true, orderLineId: true, itemGroupId: true, assetId: true, quantity: true, status: true, metadata: true,
      orderLine: { select: { orderId: true } }, itemGroup: { select: { tenantId: true, workspaceId: true } } } },
    reservations: { where: { tenantId, workspaceId }, take: limit + 1, orderBy: { id: "asc" },
      select: { id: true, orderLineId: true, itemGroupId: true, locationId:true, status:true, quantity: true, releasedQuantity: true } },
    stockDispositions: { where: { tenantId, workspaceId }, take: limit + 1, orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: { id: true, itemGroupId: true, assetId: true, quantity: true, receivedAt: true, createdAt: true, returnBatchKey: true, dedupeKey: true } }
  } });
  if (!order) throw new NotFoundException("未找到本人原订单");
  const clock = observedAt ? {at:observedAt} : (await tx.$queryRaw<{ at: Date }[]>(sql`SELECT date_trunc('milliseconds',clock_timestamp() AT TIME ZONE 'UTC') AS at`))[0];
  if (!clock?.at || !Number.isFinite(clock.at.getTime())) throw new NotFoundException("原订单观察时点不可用");
  const cutoff = clock.at.getTime();
  const bounded = order.allocations.length <= limit && order.stockDispositions.length <= limit && order.reservations.length <= limit;
  // 与原订单详情使用同一业务状态；Prisma 枚举名不是客户端用来核对快照的状态值。
  const result: WaitlistOrderProgress = { observedAt: clock.at.toISOString(), orderUpdatedAt: order.updatedAt.toISOString(),
    orderNo: order.orderNo, status: order.status.toLowerCase(),
    originalServices: await originalServices(tx, { tenantId, workspaceId }, customerId, orderId, orderKey, order, cutoff),
    startAt: order.startAt.toISOString(), endAt: order.endAt.toISOString(), effectiveEndAt: instant(order.effectiveEndAt),
    ...(order.fulfillmentMode === "carrier_shipping" ? { carrierRentalStartAt: instant(order.actualRentalStartAt),
      carrierRentalDueAt: instant(order.carrierRentalDueAt) } : {}),
    cancelledAt: instant(order.cancelledAt), completedAt: instant(order.completedAt),
    pickups: [], returns: [], warehouseReceipts: [],
    evidenceComplete: bounded && order.allocations.length > 0 };
  if (order.cancelledAt) {
    // 未配货的超时撤单没有分配行。仅在原撤单也明确未分配、每一份预占均原样取消，
    // 且没有实际收发记录时确认无交接；空数组或一个终态本身不能证明没领货。
    const unassigned = bounded && !order.allocations.length && !order.stockDispositions.length && !order.completedAt
      && order.reservations.length > 0 && order.reservations.every(r => r.status === "CANCELLED" && r.quantity > 0 && !r.releasedQuantity);
    const evidence = order.cancelledAt <= clock.at && (await readWaitCancellations(tx, {tenantId,workspaceId}, [{
      orderId,customerId,cancelledAt:order.cancelledAt,
      reservations:unassigned ? order.reservations.map(r=>({...r,orderId,status:"cancelled" as const})) : undefined
    }])).get(orderId);
    result.cancellation = evidence ? evidence.reason : "unknown";
    result.evidenceComplete = !!evidence && evidence.reason!=="unknown" && (result.evidenceComplete || evidence.beforeAllocation);
  }
  // 分批拆分继承同一领取凭据，只列一次原领取。归还凭据则精确绑定本批拆出的数量。
  const pickups = new Map<string, { hash: string; allocated: number; value: WaitlistOrderProgress["pickups"][number] }>();
  const conflicted = new Set<string>();
  const whole = new Map<string, { recordedAt: number; exchangeId: string | null }>();
  const sources = new Map(order.allocations.slice(0, limit).map(allocation => [allocation.id, allocation]));
  const warehouse = new Map(order.stockDispositions.slice(0, limit).map(row => [row.dedupeKey, row]));
  const reservations = new Map(order.reservations.map(r => [r.id, r]));
  // 旧整单分配可能没有预占号，部分归还只给新拆出的行补号。沿原行和实际型号核唯一预占，
  // 未释放行也参与判重，不能先滤掉它们再把另一份预占认成唯一。显式错号不允许回退。
  type Reservation = typeof order.reservations[number];
  const lineKey = (line:string,item:string) => JSON.stringify([line,item]);
  const unique = new Map<string,Reservation | null>();
  if (bounded) for (const r of order.reservations) {
    const key = lineKey(r.orderLineId,r.itemGroupId);
    unique.set(key,unique.has(key) ? null : r);
  }
  const allocationReservations = new Map<string,Reservation>();
  const inUse = new Map<string,number>();
  for (const part of sources.values()) {
    if (!part.itemGroupId || part.orderLine.orderId !== orderId) continue;
    const metadata = isObject(part.metadata) ? part.metadata : undefined;
    if (part.metadata !== null && !metadata) continue;
    const key = metadata?.reservationId;
    const r = key === undefined ? unique.get(lineKey(part.orderLineId,part.itemGroupId))
      : typeof key === "string" && reservations.get(key);
    if (!r || r.orderLineId !== part.orderLineId || r.itemGroupId !== part.itemGroupId
      || r.quantity <= 0 || r.releasedQuantity < 0 || r.releasedQuantity > r.quantity
      || metadata?.locationId !== undefined && metadata.locationId !== r.locationId) continue;
    allocationReservations.set(part.id,r);
    if (part.status === "picked_up") inUse.set(r.id,(inUse.get(r.id) ?? 0) + part.quantity);
  }
  // 预占可能在取货前因撤行部分释放。只核尚未释放的实物，不把已释放量一概当作已归还。
  if (order.reservations.some(r => r.status === "FULFILLED"
    ? r.quantity - r.releasedQuantity !== (inUse.get(r.id) ?? 0) : inUse.has(r.id))) result.evidenceComplete = false;
  const consumed:Consumption[]=[], used=new Map<string,number>();
  const pools=new Map<string,{itemGroupId:string;locationId:string;quantity:number}>();
  const consumptionCount=order.allocations.filter(a=>a.status==="consumed").length;
  for (const allocation of order.allocations.slice(0, limit)) {
    const metadata = isObject(allocation.metadata) ? allocation.metadata : undefined;
    const pickup = allocationPickupReceiptSchema.safeParse(metadata?.pickupReceipt);
    const source = pickup.success ? sources.get(pickup.data.sourceAllocationId) : undefined;
    const sourceMetadata = source && isObject(source.metadata) ? source.metadata : undefined;
    const reservation = allocationReservations.get(allocation.id);
    if (!reservation && (allocation.status === "picked_up" || allocation.status === "returned")) result.evidenceComplete = false;
    const originalPickup = allocationPickupReceiptSchema.safeParse(sourceMetadata?.pickupReceipt);
    const coherentPickup = pickup.success && !!source && source.orderLine.orderId === orderId
      && (source.status === "picked_up" || source.status === "returned")
      && (allocation.status === "picked_up" || allocation.status === "returned")
      && source.orderLineId === allocation.orderLineId && originalPickup.success && originalPickup.data.sourceAllocationId === source.id
      && source.itemGroupId === allocation.itemGroupId && source.assetId === allocation.assetId
      && (source.id === allocation.id || (!source.assetId && !!source.itemGroupId
        && !!reservation && allocationReservations.get(source.id)?.id === reservation.id))
      && requestFingerprint(pickup.data) === requestFingerprint(originalPickup.data);
    if (allocation.orderLine.orderId !== orderId || !Number.isSafeInteger(allocation.quantity) || allocation.quantity <= 0) {
      result.evidenceComplete = false;
      continue;
    }
    // 同一订单行可以先后分配不同型号。只跟随领取凭据与拆分共同指向的原分配，不查询当前商品名称。
    const item = allocation.itemGroup?.tenantId === tenantId && allocation.itemGroup.workspaceId === workspaceId
      && allocation.itemGroupId && waitId.safeParse(allocation.itemGroupId).data === allocation.itemGroupId
      ? { itemGroupId: allocation.itemGroupId } : {};
    if (allocation.status==="consumed") {
      const r=reservation;
      if (!r || !item.itemGroupId || allocation.assetId!==null || r.itemGroupId!==item.itemGroupId
        || r.orderLineId!==allocation.orderLineId || r.status!=="RELEASED" || r.quantity!==r.releasedQuantity
        || metadata?.pickupReceipt!==undefined || metadata?.returnReceipt!==undefined
        || metadata?.locationId!==undefined && metadata.locationId!==r.locationId) continue;
      const {itemGroupId,locationId}=r, key=`consume:${orderId}:${itemGroupId}:${locationId}`;
      const pool=pools.get(key), quantity=(used.get(r.id) ?? 0)+allocation.quantity;
      if (quantity>r.quantity || pool && (pool.itemGroupId!==itemGroupId || pool.locationId!==locationId)) continue;
      used.set(r.id,quantity);
      pools.set(key,{itemGroupId,locationId,quantity:(pool?.quantity ?? 0)+allocation.quantity});
      consumed.push({allocationId:allocation.id,orderLineId:r.orderLineId,itemGroupId,quantity:allocation.quantity});
      continue;
    }
    if (pickup.success && coherentPickup && pickup.data.orderLineId === allocation.orderLineId && pickup.data.quantity >= allocation.quantity
      && Date.parse(pickup.data.pickedUpAt) >= order.createdAt.getTime() && Date.parse(pickup.data.recordedAt) <= cutoff) {
      const { batchId, sourceAllocationId, orderLineId, quantity, pickedUpAt, recordedAt } = pickup.data;
      const key = JSON.stringify([sourceAllocationId, orderLineId]), digest = requestFingerprint(pickup.data);
      const previous = pickups.get(key), allocated = (previous?.allocated ?? 0) + allocation.quantity;
      if (previous && previous.hash !== digest || allocated > quantity) { conflicted.add(key); result.evidenceComplete = false; }
      else pickups.set(key, { hash: digest, allocated, value: { batchId, sourceAllocationId, orderLineId, ...item, quantity, pickedUpAt, recordedAt } });
    } else if (metadata?.pickupReceipt !== undefined || ["picked_up", "returned"].includes(allocation.status)) {
      result.evidenceComplete = false;
    }
    const receipt = returned.safeParse(metadata?.returnReceipt);
    const exchangeOut = receipt.success && receipt.data.batchId.startsWith("exchange:");
    if (receipt.success && pickup.success && coherentPickup && allocation.status === "returned"
      && (!exchangeOut || typeof metadata?.exchangeId === "string" && receipt.data.batchId === "exchange:" + metadata.exchangeId)
      && receipt.data.orderLineId === allocation.orderLineId
      && receipt.data.sourceAllocationId === pickup.data.sourceAllocationId && receipt.data.quantity === allocation.quantity
      && pickup.data.orderLineId === allocation.orderLineId && pickup.data.quantity >= allocation.quantity
      && Date.parse(pickup.data.pickedUpAt) >= order.createdAt.getTime()
      && Date.parse(pickup.data.recordedAt) <= cutoff && Date.parse(receipt.data.returnedAt) >= Date.parse(pickup.data.pickedUpAt)
      && Date.parse(receipt.data.returnedAt) <= cutoff) {
      // 只把同批、同预占和同一拆分对应的仓库原件算入完整性。缺仓库原件仍可单列已核归还，
      // 不从实收时间反推客户交接，也不能拿另一行相同数量的实收补齐。
      const stock = reservation && warehouse.get(`${receipt.data.batchId}:${reservation.id}:${allocation.id}`);
      if (!stock || stock.returnBatchKey !== receipt.data.batchId || stock.itemGroupId !== allocation.itemGroupId
        || stock.assetId !== allocation.assetId || stock.quantity !== allocation.quantity
        || stock.receivedAt.getTime() < Date.parse(receipt.data.returnedAt)) result.evidenceComplete = false;
      result.returns.push({ allocationId: allocation.id, batchId: receipt.data.batchId, sourceAllocationId: receipt.data.sourceAllocationId,
        orderLineId: allocation.orderLineId, ...item, quantity: allocation.quantity, returnedAt: receipt.data.returnedAt });
    } else if (allocation.status === "returned" && metadata?.returnReceipt === undefined && coherentPickup && pickup.success
      && pickup.data.sourceAllocationId === allocation.id && (order.status === "SETTLING" || order.status === "COMPLETED")) {
      // finishReturn 不写分批交回时刻。这里只标出必须由整单实收原件证明的余量，不生成客户交回记录。
      whole.set(allocation.id, { recordedAt: Date.parse(pickup.data.recordedAt),
        exchangeId: pickup.data.basis === "exchange" ? pickup.data.batchId : null });
    } else if (metadata?.returnReceipt !== undefined || allocation.status === "returned"
      || pickup.success && pickup.data.sourceAllocationId !== allocation.id) result.evidenceComplete = false;
  }
  if (consumptionCount || result.evidenceComplete) {
    if (!bounded || consumptionCount!==consumed.length || order.allocations.some(a=> {
      const held=allocationReservations.get(a.id);
      return held && used.has(held.id) && (a.status==="returned" || a.status==="picked_up");
    })
      || !await consumedStock(tx,{tenantId,workspaceId},orderId,pools)) result.evidenceComplete=false;
    else if (consumptionCount) result.consumptions=consumed;
  }
  // 原领取数量 = 当前原分配余量 + 该分配拆出的全部归还量。少行或有界读取截断不能标为完整。
  for (const { allocated, value } of pickups.values()) if (allocated !== value.quantity) result.evidenceComplete = false;
  result.pickups = [...pickups].filter(([key]) => !conflicted.has(key)).map(([, entry]) => entry.value)
    .sort((a, b) => Date.parse(a.pickedUpAt) - Date.parse(b.pickedUpAt) || a.orderLineId.localeCompare(b.orderLineId));
  result.returns = result.returns.filter(receipt => !conflicted.has(JSON.stringify([receipt.sourceAllocationId, receipt.orderLineId])))
    .sort((a, b) => Date.parse(a.returnedAt) - Date.parse(b.returnedAt) || a.allocationId.localeCompare(b.allocationId));
  // 按 recordReturnDispositions 的原键反查，批号可带冒号。不同拆分或两次换机即使同型号、同数量也不能互认。
  const byPart = new Map<string, typeof order.allocations[number] | null>();
  const quantityByReservation = new Map<string, number>();
  if (bounded) {
    for (const part of order.allocations) {
      if (part.status !== "returned") continue;
      const r = allocationReservations.get(part.id);
      if (!r || r.releasedQuantity > r.quantity
        || !Number.isSafeInteger(part.quantity) || part.quantity <= 0) continue;
      const suffix = r.id + ":" + part.id;
      byPart.set(suffix, byPart.has(suffix) ? null : part);
      quantityByReservation.set(r.id, (quantityByReservation.get(r.id) ?? 0) + part.quantity);
    }
  }
  const suffixOf = (receipt: typeof order.stockDispositions[number]) => {
    const prefix = receipt.returnBatchKey + ":";
    return receipt.dedupeKey.startsWith(prefix) ? receipt.dedupeKey.slice(prefix.length) : "";
  };
  const seen = new Set<string>();
  for (const stock of order.stockDispositions) {
    const suffix = suffixOf(stock);
    if (seen.has(suffix)) byPart.delete(suffix);
    seen.add(suffix);
  }
  const byReturn = new Map(result.returns.map(row => [row.allocationId, row]));
  const receivedBySource = new Map<string, number>();
  // 免检走原订单规则和交接批号；有检查时只认同单、无拆分明细的归还检查。
  // 分批缺收据不能仅凭后来关单补成整单，换出也不能借另一件的检查。
  const fullReceipts = new Map(bounded && whole.size ? (await tx.$queryRaw<{id:string; inspected:boolean; exchangeId:string|null}[]>(sql`
    SELECT d.id,d."inspectionId" IS NOT NULL AS inspected,i.results#>>'{__r1InspectionMeta,exchangeId}' AS "exchangeId"
    FROM rental_stock_dispositions d
    JOIN rental_orders o ON o."tenantId"=d."tenantId" AND o."workspaceId"=d."workspaceId" AND o.id=d."orderId"
    LEFT JOIN rental_inspection_records i ON i."tenantId"=d."tenantId" AND i."workspaceId"=d."workspaceId"
      AND i."orderId"=d."orderId" AND i.id=d."inspectionId" AND i.stage='return'
    WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId} AND d."orderId"=${orderId} AND o."customerId"=${customerId}
      AND (
        (d."inspectionId" IS NULL AND d."returnBatchKey" ~ '^handover-return_[0-9a-f]{8}$'
          AND o."ruleSnapshot"#>'{fulfillment,returnInspectionRequired}'='false'::jsonb)
        OR (i."createdAt" BETWEEN o."createdAt" AND d."receivedAt" AND i.results#>'{__r1InspectionMeta,returnedItems}'='[]'::jsonb))`))
    .map(row=>[row.id,row] as const) : []);
  // 仓库实收不是客户归还或结算完成；整单/分批实收均保留自己的原数量和时点。
  for (const receipt of order.stockDispositions.slice(0, limit)) {
    const receivedAt = instant(receipt.receivedAt);
    if (!receivedAt || receipt.receivedAt < order.createdAt || receipt.receivedAt > receipt.createdAt || receipt.createdAt.getTime() > cutoff
      || !Number.isSafeInteger(receipt.quantity) || receipt.quantity <= 0) {
      result.evidenceComplete = false;
      continue;
    }
    const part = byPart.get(suffixOf(receipt));
    const r = part && allocationReservations.get(part.id);
    const handover = part && byReturn.get(part.id);
    // 换入件整单归还仍使用该次换货的检查模板。换出件的检查有 returnedItems，不能替代这里的整单实收。
    const pickup = part && whole.get(part.id), full = fullReceipts.get(receipt.id);
    // 取货前撤行也会释放预占，不能据此虚增实收量。逐份原处置才是数量凭据，累计不得超过已释放量。
    const linked = part && r && (quantityByReservation.get(r.id) ?? Infinity) <= r.releasedQuantity
      && part.itemGroupId === receipt.itemGroupId && part.assetId === receipt.assetId && part.quantity === receipt.quantity
      && (handover ? handover.batchId === receipt.returnBatchKey && Date.parse(handover.returnedAt) <= receipt.receivedAt.getTime()
        : full && pickup && (!full.inspected || full.exchangeId === pickup.exchangeId) && pickup.recordedAt <= receipt.receivedAt.getTime());
    if (linked) {
      const sourceId = handover?.sourceAllocationId ?? part.id;
      receivedBySource.set(sourceId, (receivedBySource.get(sourceId) ?? 0) + receipt.quantity);
      if (!handover) whole.delete(part.id);
    } else result.evidenceComplete = false;
    result.warehouseReceipts.push({ receiptId: receipt.id, itemGroupId: receipt.itemGroupId, quantity: receipt.quantity, receivedAt,
      ...(linked ? { allocation: { orderLineId: part.orderLineId, allocationId: part.id } } : {}) });
  }
  if (whole.size) result.evidenceComplete = false;
  // 余量以原分配当前状态为准，逐份核到实收。分批原交回与仓库入库是同一份数量，不能各减一次。
  // 拆出的归还分配以 sourceAllocationId 回到原领取；换入另起分配，不能按订单行净额互抵。
  if (result.evidenceComplete) {
    const pending = new Map<string, number>();
    for (const part of result.pickups) {
      const source = sources.get(part.sourceAllocationId);
      const remaining = source?.status === "returned" ? 0 : source?.status === "picked_up" ? source.quantity : undefined;
      if (!part.itemGroupId || remaining === undefined || remaining + (receivedBySource.get(part.sourceAllocationId) ?? 0) !== part.quantity) {
        result.evidenceComplete = false;
        break;
      }
      pending.set(part.sourceAllocationId, remaining);
    }
    if (result.evidenceComplete) for (const part of result.pickups) part.pendingReturnQuantity = pending.get(part.sourceAllocationId);
  }
  return result;
}
