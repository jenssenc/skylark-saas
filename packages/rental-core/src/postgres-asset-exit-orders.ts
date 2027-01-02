/** 原交接及保证金的退出围栏。库存事务只用阻断结果，订单导航另由原订单范围裁定。 */
import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { AssetExitRecord } from "./asset-exit";
import type { ActiveReservationRow } from "./postgres-core-facts";
import { RENTAL_OFFLINE_PAYMENT_METHOD_CODES, type RentalRuleConfig } from "./contracts";
import { bufferedRentalPeriod, reservedRentalPeriod } from "./occupancy";
import { carrierBillableWindow, carrierShipmentInventoryMutationBlocked } from "./carrier-shipment";
import { pendingExtensionCountsAsDue } from "./extension-lifecycle";
import { depositOperations, offlineDepositReceipts, type DepositAudit } from "./offline-deposit-receipts";
import { assertActionApplies, deriveFundingLedgers, isRealFundingEvent, resolveOfflineFundingEvents } from "./funding-events";
import { hasOriginalRentalCurrency, sumMoney } from "./money";
import { postgresUtc } from "./postgres-utc";

const eventSchema = z.object({ id: z.string(), tenantId: z.string(), workspaceId: z.string(), orderId: z.string(),
  instrument: z.enum(["deposit", "preauthorization"]), action: z.enum(["initiate", "append", "capture", "refund", "capture_refund", "release", "fail"]),
  amount: z.number().finite().nonnegative(), at: z.date(), provider: z.enum(["mock", "offline", "alipay", "wechat_pay", "stripe"]),
  paymentMethod: z.enum(RENTAL_OFFLINE_PAYMENT_METHOD_CODES).optional(), idempotencyKey: z.string().min(1) });
const reservationBuffers = z.object({ fulfillment: z.object({ pickupBufferMinutes: z.number().int().nonnegative().optional(),
  returnBufferMinutes: z.number().int().nonnegative().optional() }).optional() });

function securitySelection(tenantId: string, workspaceId: string) {
  const scope = { tenantId, workspaceId };
  const security = { ...scope, instrument: { not: "rental" } };
  const reference = { id: true, tenantId: true, workspaceId: true, orderId: true, instrument: true, amount: true, paymentMethod: true } as const;
  return {
    id: true, status: true, currency: true, legacyDepositUnverified: true, legacyDepositUnverifiedAmount: true, depositAmount: true, preAuthAmount: true,
    fulfillmentMode: true, actualRentalStartAt: true,
    carrierShipmentEvents: { where: scope, take: 5, select: { type: true, occurredAt: true, evidenceFileAssetIds: true } },
    fundingEvents: { where: security, take: 201, select: { ...reference, action: true, provider: true, idempotencyKey: true, at: true } },
    offlinePaymentRegistrations: { where: security, take: 201, select: { ...reference, status: true, fundingEventId: true,
      confirmedAt: true, confirmedBy: true, evidenceFileAssetId: true } },
    paymentIntents: { where: { ...security, status: { notIn: ["closed", "failed"] } }, take: 1, select: { id: true } },
    extensions: { where: { ...scope, status: { in: ["effective", "pending_payment"] } }, take: 201,
      select: { status: true, currency: true, depositDelta: true, preAuthDelta: true } }
  } satisfies Prisma.RentalOrderSelect;
}

type OrderSecurity = Prisma.RentalOrderGetPayload<{ select: ReturnType<typeof securitySelection> }>;

/** 承运交寄只停止计租。原仓库验收完成前，或补录的交接早于仓库验收，实物仍处在原单链上。 */
function unresolvedHandover(order: OrderSecurity, at: Date) {
  if (order.status === "RETURN_INSPECTION" || order.status === "READY_FOR_PICKUP") return true;
  const events = order.carrierShipmentEvents;
  if (!events.length) return order.fulfillmentMode === "carrier_shipping" && !!order.actualRentalStartAt;
  if (order.fulfillmentMode !== "carrier_shipping" || carrierShipmentInventoryMutationBlocked(events) || events.length !== 4) return true;
  if (events.some(({ evidenceFileAssetIds }) => !Array.isArray(evidenceFileAssetIds)
    || !evidenceFileAssetIds.some(id => typeof id === "string" && id.trim()))) return true;
  const times = new Map(events.map(row => [row.type, row.occurredAt]));
  const sent = times.get("outbound_dispatched"), signed = times.get("customer_signed");
  const handoff = times.get("customer_handoff"), received = times.get("warehouse_received");
  return !sent || !signed || !handoff || !received || signed.getTime() !== order.actualRentalStartAt?.getTime()
    || signed < sent || !carrierBillableWindow({ signedAt: signed, handoffAt: handoff }) || received < handoff || received > at;
}

function unresolvedSecurity(order: OrderSecurity, at: Date, logs: DepositAudit[]) {
  const { fundingEvents, offlinePaymentRegistrations: offline, extensions } = order;
  // 现有在线支付端口只核租金。单独出现的非租金支付意图缺少原域结清依据，不能按已收或已退放行。
  if (order.legacyDepositUnverified !== false || Number(order.legacyDepositUnverifiedAmount) !== 0 || order.paymentIntents.length
    || fundingEvents.length > 200 || offline.length > 200 || extensions.length > 200) return true;
  // 与原资金页一致，待补续租只在原订单仍可办理时计入，结算后遗留的待补行不追作新应收。
  const applicable = extensions.filter(row => row.status === "effective" || pendingExtensionCountsAsDue(order.status));
  if (applicable.some(row => (Number(row.depositDelta) || Number(row.preAuthDelta)) && !hasOriginalRentalCurrency(order.currency, row.currency)))
    return true;
  if (fundingEvents.length && !hasOriginalRentalCurrency(order.currency, order.currency)) return true;
  const events = [];
  for (const row of fundingEvents) {
    const parsed = eventSchema.safeParse({ ...row, amount: Number(row.amount), paymentMethod: row.paymentMethod ?? undefined });
    if (!parsed.success) return true;
    try { assertActionApplies(parsed.data.instrument, parsed.data.action); }
    catch (error) { if (error instanceof BadRequestException) return true; throw error; }
    events.push(parsed.data);
  }
  const resolved = resolveOfflineFundingEvents(events, offline);
  const real = resolved.filter(isRealFundingEvent);
  // 原服务的外部渠道只办理租金，保证金实款目前须有完整的线下登记和原凭证。
  const evidence = offlineDepositReceipts(real, offline, logs);
  if (!evidence || [...evidence.balances.values()].some(value => value !== 0)) return true;
  if (resolved.some(event => event.provider === "mock" && (event.action === "capture_refund" || event.paymentMethod || event.idempotencyKey.startsWith("staff-offline:")))) return true;
  // 分开核对真实和演练余额，禁止用模拟退款抵消真实押金或用预授权释放抵消押金。
  const { deposit, preauthorization } = deriveFundingLedgers(real);
  const simulated = resolved.filter(event => event.provider === "mock");
  const simulation = deriveFundingLedgers(simulated);
  if (deposit.balance !== 0 || preauthorization.balance !== 0 || simulation.deposit.balance !== 0 || simulation.preauthorization.balance !== 0) return true;
  // 今日已清的保证金不能追溯放行到仍未清的时点。
  for (const ledger of [real, simulated]) {
    const then = deriveFundingLedgers(ledger.filter(event => event.at <= at));
    if (then.deposit.balance !== 0 || then.preauthorization.balance !== 0) return true;
  }
  if (!["RENTING", "RETURN_INSPECTION", "SETTLING", "COMPLETED"].includes(order.status)) return false;
  const due = sumMoney([Number(order.depositAmount), ...applicable.map(row => Number(row.depositDelta))]);
  const authorization = sumMoney([Number(order.preAuthAmount), ...applicable.map(row => Number(row.preAuthDelta))]);
  return due > deposit.collected || authorization > preauthorization.frozen;
}

/** 原预占已计入库存峰值，只找未被它覆盖的分配量。旧分配须能唯一回到原行。
 * 实际退出还核待领分配，采购原交接回读保留实领范围。分批归还按未交回余量核对。 */
export async function uncoveredLotPickups(tx: RentalCoreFactTransaction, record: AssetExitRecord, includeAssigned = false) {
  const { tenantId, workspaceId, source: { itemGroupId, target: { locationId } } } = record;
  const observedAt = record.disposition ? new Date(record.disposition.recordedAt) : new Date();
  return tx.$queryRaw<Array<{ orderId: string; pickedUp: boolean }>>(sql`
    WITH pickups AS (
      SELECT a."orderId", a.quantity, a.status='picked_up' AS picked_up, r.id, r.quantity-r."releasedQuantity" AS remaining,
        COUNT(r.id) OVER (PARTITION BY a.id) AS matches
      FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
      LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
        AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
        AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
        AND (r.status='fulfilled' OR ${includeAssigned} AND a.status<>'picked_up' AND r.status='confirmed')
        AND (r."expiresAt" IS NULL OR r."expiresAt">=${postgresUtc(observedAt)})
      WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND a."assetId" IS NULL
        ${record.disposition ? sql`AND o."createdAt"<=${postgresUtc(observedAt)}` : sql``}
        AND a."itemGroupId"=${itemGroupId}
        AND (a.status='picked_up' OR ${includeAssigned} AND a.status IN ('pre_assigned','locked','allocated'))
        AND COALESCE(r."locationId",a.metadata->>'locationId',o."fulfillmentLocationId")=${locationId}
    )
    SELECT "orderId", BOOL_OR(picked_up) AS "pickedUp" FROM pickups GROUP BY "orderId",id,remaining
    HAVING BOOL_OR(matches<>1 OR quantity<=0) OR SUM(quantity)>remaining LIMIT 201`);
}

/** 原取消、部分取消及软预占到期保留释放之前的占用。原变更前后像按预占键核数量。 */
export async function endedExitReservations(tx: RentalCoreFactTransaction, record: AssetExitRecord, since: Date,
  observedAt: Date, capacityAdded: boolean) {
  const { tenantId, workspaceId, fields: { target }, source: { itemGroupId } } = record;
  const checkedAt = new Date();
  type Cancellation = { reservationId: string; at: Date; quantity: unknown; verified: boolean };
  const partials = await tx.$queryRaw<Cancellation[]>(sql`
    SELECT r.id AS "reservationId",c."appliedAt" AS at,post->'releasedQuantity' AS quantity,
      (prior->'quantity'=to_jsonb(r.quantity) AND post->'quantity'=to_jsonb(r.quantity)
        AND prior->'releasedQuantity'='0'::jsonb AND c."appliedAt">=r."createdAt"
        AND c."appliedAt"<=coalesce(o."cancelledAt",${postgresUtc(checkedAt)})) AS verified
    FROM rental_reservations r JOIN rental_orders o ON o.id=r."orderId"
      AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
    JOIN rental_order_changes c ON c."tenantId"=r."tenantId" AND c."workspaceId"=r."workspaceId" AND c."orderId"=r."orderId"
      AND c.type='partial_line_cancel' AND c.status='applied' AND c.request->'lineIds' @> jsonb_build_array(r."orderLineId")
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."beforeSnapshot"->'reservations')='array'
      THEN c."beforeSnapshot"->'reservations' END) prior ON prior->>'id'=r.id
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c."afterSnapshot"->'reservations')='array'
      THEN c."afterSnapshot"->'reservations' END) post ON post->>'id'=r.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r."itemGroupId"=${itemGroupId}
      AND r."locationId"=${target.locationId} AND (c."appliedAt">${postgresUtc(since)} OR o."cancelledAt">${postgresUtc(since)})
    ORDER BY r.id,c.id LIMIT 10001`);
  if (partials.length > 10000) throw new ServiceUnavailableException("原部分取消超过一次可核范围，未确认退出");
  const cancellations = new Map<string, Cancellation>();
  for (const part of partials) {
    if (cancellations.has(part.reservationId)) part.verified = false;
    cancellations.set(part.reservationId, part);
  }
  const rows = await tx.rentalReservation.findMany({ where: { tenantId, workspaceId, itemGroupId, locationId: target.locationId,
    order: { tenantId, workspaceId }, OR: [
      { status: "CANCELLED", order: { status: { in: ["CANCELLED", "NO_SHOW"] }, cancelledAt: { gt: since } } },
      { status: { in: ["SOFT", "EXPIRED"] }, expiresAt: { gt: since, lt: checkedAt } },
      { id: { in: [...cancellations.keys()] } }
    ] },
    select: { id: true, orderId: true, orderLineId: true, status: true, quantity: true, releasedQuantity: true, startAt: true, endAt: true, createdAt: true, expiresAt: true,
      orderLine: { select: { orderId: true, cancelledQuantity: true } },
      order: { select: { cancelledAt: true, actualRentalStartAt: true, ruleSnapshot: true,
        allocations: { where: { assetId: { in: target.kind === "asset" ? [target.id] : [] } }, select: { orderLineId: true } } } } },
    orderBy: { id: "asc" }, take: 10001 });
  if (rows.length > 10000) throw new ServiceUnavailableException("原释放预约超过一次可核范围，未确认退出");
  const reservations: ActiveReservationRow[] = [], atHandover: ActiveReservationRow[] = [], unverified = new Set<string>();
  for (const row of rows) {
    const terminal = ["CANCELLED", "SOFT", "EXPIRED"].includes(row.status);
    const releasedAt = terminal ? row.order.cancelledAt ?? row.expiresAt : null;
    const part = cancellations.get(row.id), cancelled = part ? part.quantity : 0;
    if (!reservationBuffers.safeParse(row.order.ruleSnapshot).success || terminal && (!releasedAt || row.createdAt > releasedAt)
      || row.orderLine.orderId !== row.orderId || row.startAt >= row.endAt || !Number.isSafeInteger(row.quantity) || row.quantity <= 0
      || typeof cancelled !== "number" || !Number.isSafeInteger(cancelled) || cancelled < 0 || cancelled > row.quantity
      || part && (!part.verified || part.at > checkedAt || cancelled === 0) || row.orderLine.cancelledQuantity > 0 && !part) {
      unverified.add(row.orderId);
      continue;
    }
    const rule = row.order.ruleSnapshot as unknown as RentalRuleConfig;
    const before = rule.fulfillment?.pickupBufferMinutes ?? 0, after = rule.fulfillment?.returnBufferMinutes ?? 0;
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)
      || !Number.isFinite(new Date(row.startAt.getTime() - before * 60000).getTime())
      || !Number.isFinite(new Date(row.endAt.getTime() + after * 60000).getTime())) {
      unverified.add(row.orderId);
      continue;
    }
    const period = bufferedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(), rule);
    const released = Math.min(releasedAt?.getTime() ?? part!.at.getTime(), row.expiresAt?.getTime() ?? Infinity);
    // 明确分配在计划起租前也须释放。缺少绑定起止时，不能用尚未进入租期或池内余量放行。
    if (Math.max(since.getTime(), row.createdAt.getTime()) < released
      && row.order.allocations.some(allocation => allocation.orderLineId === row.orderLineId)) {
      unverified.add(row.orderId);
      continue;
    }
    const from = Math.max(since.getTime(), row.createdAt.getTime(), Date.parse(period.startAt));
    const until = Math.min(released, Date.parse(period.endAt));
    // 预约在交接日仍然有效，即使在起租前才取消，也不能把取消结果倒填到原交接日。
    // 整单取消保留当时的未释放量；只部分取消时，在原有效行之外仅加回当时尚未取消的份额。
    const held = row.createdAt <= since && released > since.getTime() && Date.parse(period.endAt) > since.getTime();
    if (!held && from >= until) continue;
    // 到期恰跨当前预占的读取边界时，原读口未提供逐行键，须保留待核以守住去重。
    if (row.releasedQuantity !== cancelled || terminal && row.order.actualRentalStartAt
      || terminal && row.status !== "CANCELLED" && row.expiresAt && row.expiresAt >= observedAt) {
      unverified.add(row.orderId);
      continue;
    }
    if (held) {
      const quantity = terminal ? row.quantity - (part && part.at <= since ? cancelled : 0) : cancelled;
      if (quantity > 0) atHandover.push({ orderId: row.orderId, itemGroupId, locationId: target.locationId, quantity, ...period });
    }
    if (from >= until) continue;
    if (terminal && row.quantity > cancelled) reservations.push({ orderId: row.orderId, itemGroupId, locationId: target.locationId,
      quantity: row.quantity - cancelled, startAt: new Date(from).toISOString(), endAt: new Date(until).toISOString() });
    const partialEnd = Math.min(until, part?.at.getTime() ?? until);
    if (cancelled > 0 && from < partialEnd) reservations.push({ orderId: row.orderId, itemGroupId, locationId: target.locationId,
      quantity: cancelled, startAt: new Date(from).toISOString(), endAt: new Date(partialEnd).toISOString() });
  }
  if (atHandover.length || capacityAdded) {
    // 释放或补货都可能掩盖交接时已承诺的未来租期。后来的替补订单只参与当前峰值。
    const retained = await tx.rentalReservation.findMany({ where: { tenantId, workspaceId, itemGroupId, locationId: target.locationId,
      order: { tenantId, workspaceId }, createdAt: { lte: since }, status: { in: ["SOFT", "CONFIRMED", "FULFILLED"] },
      OR: [{ expiresAt: null }, { expiresAt: { gte: checkedAt } }] },
      select: { orderId: true, startAt: true, endAt: true, status: true, quantity: true, releasedQuantity: true,
        order: { select: { ruleSnapshot: true } } }, take: 10001 });
    if (retained.length > 10000) throw new ServiceUnavailableException("交接时预约超过一次可核范围，未确认退出");
    for (const row of retained) {
      const quantity = row.quantity - row.releasedQuantity;
      if (quantity === 0) continue;
      if (quantity < 0 || row.startAt >= row.endAt || !reservationBuffers.safeParse(row.order.ruleSnapshot).success) {
        unverified.add(row.orderId);
        continue;
      }
      const rule = row.order.ruleSnapshot as unknown as RentalRuleConfig;
      atHandover.push({ orderId: row.orderId, itemGroupId, locationId: target.locationId, quantity,
        ...reservedRentalPeriod(row.startAt.toISOString(), row.endAt.toISOString(), row.status, rule, since) });
    }
  }
  return { reservations, atHandover, unverified };
}

export async function linkedExitOrders(tx: RentalCoreFactTransaction, record: AssetExitRecord, at: Date, lock: boolean) {
  const { tenantId, workspaceId, source: { target, itemGroupId, effectiveFrom } } = record;
  // 换机后原状态历史仍能定位原保证金。数量型只沿同型号同地点核对，已在批次生效前结束的订单不属于该批。
  // 采购退回核的是已发生的交接。扣减之后新建的同池订单只使用余量，不属于这笔原交接。
  const link = target.kind === "asset" ? sql`o.id IN (
    SELECT a."orderId" FROM rental_allocations a WHERE a."assetId"=${target.id} AND a.status<>'released'
    UNION SELECT h."sourceId" FROM rental_asset_status_history h WHERE h."tenantId"=${tenantId} AND h."workspaceId"=${workspaceId}
      AND h."assetId"=${target.id} AND h.source='order' AND h."sourceId" IS NOT NULL
    UNION SELECT d."orderId" FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
      AND d."assetId"=${target.id})`
    : sql`o.id IN (SELECT r."orderId" FROM rental_reservations r WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=${itemGroupId} AND r."locationId"=${target.locationId}
      UNION SELECT a."orderId" FROM rental_allocations a JOIN rental_orders assigned ON assigned.id=a."orderId"
        WHERE assigned."tenantId"=${tenantId} AND assigned."workspaceId"=${workspaceId} AND a."assetId" IS NULL
        AND a."itemGroupId"=${itemGroupId} AND a.status IN ('pre_assigned','locked','allocated','picked_up')
        AND COALESCE(a.metadata->>'locationId',assigned."fulfillmentLocationId")=${target.locationId}
      UNION SELECT d."orderId" FROM rental_stock_dispositions d WHERE d."tenantId"=${tenantId} AND d."workspaceId"=${workspaceId}
        AND d."assetId" IS NULL AND d."itemGroupId"=${itemGroupId} AND d."locationId"=${target.locationId})
      AND COALESCE(o."completedAt", o."cancelledAt", o."noShowAt", 'infinity'::timestamp)>${postgresUtc(new Date(effectiveFrom))}
      ${record.disposition ? sql`AND o."createdAt"<=${postgresUtc(new Date(record.disposition.recordedAt))}` : sql``}`;
  const refs = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT o.id FROM rental_orders o
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND ${link} ORDER BY o.id LIMIT 10001`);
  if (refs.length > 10_000) throw new ServiceUnavailableException("原订单关系超出一次可核范围，未确认退出");
  const ids = refs.map(row => row.id);
  if (lock) {
    // 单件处置也依赖同型号的未分配预约。锁住它们的原单，以免取消/到期在两次占用读取之间提交。
    const capacityRefs = target.kind === "asset" && !record.disposition ? await tx.$queryRaw<Array<{ id: string }>>(sql`
      SELECT DISTINCT r."orderId" AS id FROM rental_reservations r JOIN rental_orders o ON o.id=r."orderId"
        AND o."tenantId"=r."tenantId" AND o."workspaceId"=r."workspaceId"
      WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId}
        AND r."itemGroupId"=${itemGroupId} AND r."locationId"=${target.locationId}
        AND (r.status IN ('soft','confirmed','fulfilled','expired') AND r.quantity>r."releasedQuantity"
          AND (r."expiresAt" IS NULL OR r."expiresAt">${postgresUtc(at)}) OR o."cancelledAt">${postgresUtc(at)})
      ORDER BY id LIMIT 10001`) : [];
    const lockIds = [...new Set([...ids, ...capacityRefs.map(row => row.id)])].sort();
    if (lockIds.length > 10000) throw new ServiceUnavailableException("原订单关系超出一次可核范围，未确认退出");
    // 原订单先锁订单再拿资产。此处已持资产锁，遇在办原单直接拒绝，禁止等锁反转或跳过未核订单。
    const locked = lockIds.length ? await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_orders WHERE "tenantId"=${tenantId}
      AND "workspaceId"=${workspaceId} AND id IN (${join(lockIds)}) ORDER BY id FOR UPDATE SKIP LOCKED`) : [];
    if (locked.length !== lockIds.length) throw new ConflictException("关联订单正在办理，未能核全原交接和保证金");
  }
  if (!refs.length) return [];
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids } },
    select: securitySelection(tenantId, workspaceId), orderBy: { id: "asc" } });
  if (orders.length !== refs.length) throw new ConflictException("原交接或保证金关系已变化");
  const audits = new Map<string, DepositAudit[]>();
  // 旧员工登记可能沿原确认凭证从 mock 还原为线下实收，核对时也要读其退款与抵扣审计。
  const deposits = orders.filter(order => order.offlinePaymentRegistrations.length
    || order.fundingEvents.some(row => row.provider === "offline" && row.instrument === "deposit"));
  if (deposits.length) {
    const limit = deposits.reduce((n, order) => n + order.fundingEvents.length, 0);
    const rows = await tx.operationLog.findMany({ where: { tenantId, workspaceId, rentalOrderId: { in: deposits.map(order => order.id) },
      action: { in: depositOperations } }, take: limit + 1,
      select: { rentalOrderId: true, action: true, detail: true } });
    if (rows.length > limit) throw new ConflictException("原保证金处置记录超过可核资金流水，请核对原订单");
    for (const row of rows) {
      if (!row.rentalOrderId) throw new ConflictException("缺少原保证金处置关联订单");
      const group = audits.get(row.rentalOrderId) ?? [];
      group.push(row);
      audits.set(row.rentalOrderId, group);
    }
  }
  return orders.map(order => ({ id: order.id, deposit: unresolvedSecurity(order, at, audits.get(order.id) ?? []),
    handover: unresolvedHandover(order, at) }));
}
