/** 在统计同一快照内只展开当前页的原交易。原报价一行，部分取消和整单撤销不是另一笔转化。 */
import { ConflictException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import { orderChangeReceipt } from "./postgres-order-change-receipt";
import { z } from "zod";
import { RENTAL_PENDING_PAYMENT_TIMEOUT_REASON } from "./postgres-core-runtime";
import { requestFingerprint } from "./postgres-idempotency";
import { postgresUtc } from "./postgres-utc";
import { assertQuoteReadAccess } from "./server-quote-access";
import type { WaitActor, WaitScope, WaitTx } from "./waitlist-authority";
import type { WaitlistConversion, WaitlistConversionPage, WaitlistConversionQuery } from "./waitlist";
import { waitId } from "./waitlist-validation";

interface Link { intentId: string | null; quoteId: string; orderId: string | null; cancelled: boolean }
const changed = () => new ConflictException("转单、原报价或后续变更依据不完整，请核对原单");
const reductions = z.array(z.object({ lineId: waitId, quantity: z.number().int().positive().safe() }).strict()).min(1).max(200);
const quantities = z.object({ id: waitId, quantity: z.number().int().positive().safe(), cancelledQuantity: z.number().int().nonnegative().safe() });
const snapshots = z.array(quantities).min(1).max(200);
const quotedLine = z.object({ itemGroupId: waitId, pricingGroupId: waitId.nullish(), quantity: quantities.shape.quantity });
const orderLines = z.array(quotedLine.extend({ id: waitId, cancelledQuantity: quantities.shape.cancelledQuantity.optional() })).min(1).max(200);
const quotedLines = z.array(quotedLine).min(1).max(200);
const originalLinks = z.array(waitId).min(1).max(200);

/** 两个调用方均已核原订单可见性与候补来源。只用变更时的收据定位型号，后续换货可能改写订单行。
 * 今日累计量只能提示缺证，不能用它倒推旧截止时的撤行数。缺证时保留本人查原单的能力。 */
export async function readWaitReductions(tx: WaitTx, actor: WaitActor, ids: string[], cutoff: Date) {
  const grouped = new Map<string, WaitlistConversion["reductions"]>();
  if (!ids.length) return grouped;
  const { tenantId, workspaceId } = actor;
  const orders = await tx.rentalOrder.findMany({ where: { tenantId, workspaceId, id: { in: ids },
    ...(actor.client ? { customerId: actor.actorId } : {}) }, select: { id: true, createdAt: true, cancelledAt: true,
      lines: { take: 201, select: { id: true, quantity: true, cancelledQuantity: true } } } });
  if (orders.length !== ids.length || orders.some(row => !row.lines.length || row.lines.length > 200)) return;
  const originals = new Map(orders.map(order => [order.id,order]));
  const changes = await tx.$queryRaw<Array<{ orderId: string; sequence: number; appliedAt: Date | null;
    originalAt: string | null; items: unknown; before: unknown; after: unknown; lines: unknown; quoted: unknown; links: unknown;
    verified: boolean | null }>>(sql`
    WITH applied AS (SELECT * FROM rental_order_changes WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "orderId" IN (${join(ids)}) AND type='partial_line_cancel' AND status='applied'),
    receipts AS (SELECT "orderId","idempotencyKey",response FROM rental_order_idempotency_records
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId" IN (${join(ids)})
        AND action='order.change.partial-cancel' AND status='succeeded' AND response#>>'{change,type}'='partial_line_cancel')
    SELECT o.id AS "orderId",c.sequence,c."appliedAt",r.response#>>'{change,appliedAt}' AS "originalAt",c.diff->'items' AS items,
      c."beforeSnapshot"->'lines' AS "before",c."afterSnapshot"->'lines' AS "after",r.response#>'{order,lines}' AS lines,
      q.request->'lines' AS quoted,jsonb_path_query_array(r.response#>'{order,chargeLines}', '$[*] ? (@.type == "rental").originalOrderLineId') AS links,
      ${orderChangeReceipt(sql`r.response`,sql`o."customerId"`,sql`o."quoteId"`)}
        AND c.request->'items'=c.diff->'items' AS verified
    FROM applied c FULL JOIN receipts r ON r."orderId"=c."orderId" AND r."idempotencyKey"=c."idempotencyKey"
    JOIN rental_orders o ON o.id=COALESCE(c."orderId",r."orderId") AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
    LEFT JOIN rental_quotes q ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId" AND q."consumedOrderId"=o.id
    ORDER BY o.id,c.sequence LIMIT 1001`);
  if (changes.length > 1000) return;
  const counts = new Map<string,number>();
  for (const row of changes) {
    const order = originals.get(row.orderId), items = reductions.safeParse(row.items).data;
    const before = snapshots.safeParse(row.before).data, after = snapshots.safeParse(row.after).data, lines = orderLines.safeParse(row.lines).data;
    const quoted = quotedLines.safeParse(row.quoted).data, links = originalLinks.safeParse(row.links).data;
    if (!row.verified || !order || !row.appliedAt || row.appliedAt < order.createdAt
      || order.cancelledAt && row.appliedAt > order.cancelledAt || row.originalAt !== row.appliedAt.toISOString()
      || !items || !before || !after || !lines || !quoted || !links || !Number.isSafeInteger(row.sequence) || row.sequence < 1) return;
    const prior = new Map(before.map(line => [line.id,line])), next = new Map(after.map(line => [line.id,line]));
    const receipt = new Map(lines.map(line => [line.id,line])), removed = new Map(items.map(item => [item.lineId,item.quantity]));
    if (removed.size !== items.length || [before.length,after.length,lines.length,prior.size,next.size,receipt.size,quoted.length,links.length,new Set(links).size]
      .some(size => size !== order.lines.length)) return;
    // 原建单按报价请求顺序给租金行绑定 originalOrderLineId。不能按当前订单行顺序或同价型号猜一原一替中撤了哪一件。
    for (const [index, line] of quoted.entries()) {
      const item = receipt.get(links[index]);
      if (!item || line.itemGroupId !== item.itemGroupId || line.quantity !== item.quantity
        || (line.pricingGroupId ?? null) !== (item.pricingGroupId ?? null)) return;
    }
    for (const { id, quantity } of order.lines) {
      const a = prior.get(id), b = next.get(id), original = receipt.get(id);
      if (!a || !b || !original || a.quantity !== quantity || b.quantity !== quantity || original.quantity !== quantity
        || a.cancelledQuantity !== (counts.get(id) ?? 0) || b.cancelledQuantity !== a.cancelledQuantity + (removed.get(id) ?? 0)
        || b.cancelledQuantity > quantity || b.cancelledQuantity !== (original.cancelledQuantity ?? 0)) return;
      counts.set(id, b.cancelledQuantity);
    }
    if (items.some(item => !receipt.has(item.lineId))) return;
    if (row.appliedAt > cutoff) continue;
    const list = grouped.get(row.orderId) ?? [];
    list.push({ sequence: row.sequence, appliedAt: row.appliedAt.toISOString(), items: items.map(item => {
      const original = receipt.get(item.lineId)!;
      return { ...item, itemGroupId: original.itemGroupId, originalQuantity: original.quantity };
    }) });
    grouped.set(row.orderId, list);
  }
  if (orders.some(order => order.lines.some(line => (counts.get(line.id) ?? 0) !== line.cancelledQuantity))) return;
  return grouped;
}

function stage(link: Link) {
  return link.cancelled ? "cancelled" : link.orderId ? "converted" : "quoted";
}
/** 只读调用方已核原单及截止内的撤单。单笔可自带操作键，不能猜键，也不能用取消文案代替原收据。
 * 先按单取至多两份原记录，再核内容。不先过滤坏收据，也不让重复收据放大整页成交行。 */
type CancellationSource = { orderId: string; customerId: string; cancelledAt: Date;
  // 只在原单详情核取货前撤单。明细分页不读取或返回分配及预占快照。
  reservations?: Array<{id:string;orderId:string;orderLineId:string;itemGroupId:string;locationId:string;
    quantity:number;releasedQuantity:number;status:"cancelled"}> };
export async function readWaitCancellations(tx: WaitTx, { tenantId, workspaceId }: WaitScope,
  orders: readonly CancellationSource[]) {
  const result = new Map<string, {reason:NonNullable<WaitlistConversion["cancellation"]>;beforeAllocation:boolean}>();
  if (!orders.length) return result;
  const originals = orders.map(({ orderId, customerId, cancelledAt, reservations }) => ({ orderId, customerId, reservations,
    cancelledAt: cancelledAt.toISOString(), expected: requestFingerprint({ orderId, reason: RENTAL_PENDING_PAYMENT_TIMEOUT_REASON }) }));
  const rows = await tx.$queryRaw<Array<{ id: string; timeout: boolean | null; receipts: number; valid: boolean | null;beforeAllocation:boolean|null }>>(sql`
    SELECT o.id,bool_or(r.timeout) AS timeout,
      count(r.present)::integer AS receipts,bool_and(r.valid) AS valid,bool_and(r.unassigned) AS "beforeAllocation"
    FROM jsonb_to_recordset(CAST(${JSON.stringify(originals)} AS JSONB)) AS k("orderId" text,"customerId" text,"cancelledAt" text,expected text,reservations jsonb)
    JOIN rental_orders o ON o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=k."orderId"
      AND o."customerId"=k."customerId" AND o.status IN ('cancelled','no_show') AND o."cancelledAt">=o."createdAt"
      AND to_char(o."cancelledAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=k."cancelledAt"
    LEFT JOIN LATERAL (
      -- 客户和员工也能填写相同文案。只有原超时动作同时命中请求摘要和原单原因才归为超时。
      SELECT TRUE AS present,r.action='order.expire_pending' AS timeout,r.status='succeeded' AND r.response->>'id'=o.id
        AND r.response->>'tenantId'=o."tenantId" AND r.response->>'customerId'=k."customerId" AND r.response->>'quoteId'=o."quoteId"
        AND r.response->>'status'=o.status::text AND r.response->>'cancelledAt'=k."cancelledAt"
        AND r.response->>'cancellationReason'=o."cancellationReason" AND NULLIF(trim(o."cancellationReason"),'') IS NOT NULL
        AND (r.action='order.confirm_no_show')=(o.status='no_show')
        AND (r.action<>'order.expire_pending' OR r."requestHash"=k.expected AND o."cancellationReason"=${RENTAL_PENDING_PAYMENT_TIMEOUT_REASON}) AS valid,
        CASE WHEN k.reservations IS NOT NULL AND jsonb_typeof(r.response->'reservations')='array' THEN
          r.response->'allocations'='[]'::jsonb AND jsonb_array_length(r.response->'reservations')=jsonb_array_length(k.reservations)
          AND r.response->'reservations' @> k.reservations AND o."actualRentalStartAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM rental_inspection_records i WHERE i."tenantId"=o."tenantId" AND i."workspaceId"=o."workspaceId" AND i."orderId"=o.id)
          AND NOT EXISTS (SELECT 1 FROM rental_carrier_shipment_events e WHERE e."tenantId"=o."tenantId" AND e."workspaceId"=o."workspaceId" AND e."orderId"=o.id)
          AND NOT EXISTS (SELECT 1 FROM rental_order_idempotency_records h WHERE h."tenantId"=o."tenantId" AND h."workspaceId"=o."workspaceId"
            AND h."orderId"=o.id AND h.action IN ('order.handover','order.inspection','order.partial-return','order.change.post-pickup-exchange'))
        END AS unassigned
      FROM rental_order_idempotency_records r WHERE r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
        AND r."orderId"=o.id AND r.action IN ('order.expire_pending','order.cancel','order.confirm_no_show') LIMIT 2
    ) r ON TRUE GROUP BY o.id`);
  for (const row of rows) {
    const valid=row.receipts===1 && row.valid===true;
    result.set(row.id,{reason:!valid ? "unknown" : row.timeout ? "payment_timeout" : "cancelled",
      beforeAllocation:valid && row.beforeAllocation===true});
  }
  return result;
}
type Entry = Parameters<typeof assertQuoteReadAccess>[0] & {
  quoteId: string; customerId: string; revision: number | null; kind: WaitlistConversion["kind"];
  quoteExpiresAt: Date; consumedOrderId: string | null;
  observedAt: Date; quotedAt: Date; orderCreatedAt: Date | null; convertedAt: Date | null; orderId: string | null;
  cancelledAt: Date | null;
}

export async function readWaitConversions(tx: WaitTx, actor: WaitActor, query: WaitlistConversionQuery,
  verified: readonly Link[]): Promise<WaitlistConversionPage> {
  const { tenantId, workspaceId } = actor, { period, page = 1, pageSize = 20 } = query;
  const selected = verified.filter(link => (!query.intentId || link.intentId === query.intentId)
    && (!query.source || query.source === (link.intentId ? "intent" : "instant")) && (!query.stage || query.stage === stage(link)));
  const data: WaitlistConversionPage = { period, page, pageSize, total: selected.length, items: [] };
  const slice = selected.slice((page - 1) * pageSize, page * pageSize);
  if (!slice.length) return data;
  const cutoff = new Date(period.asOf);
  const rows = await tx.$queryRaw<Entry[]>(sql`SELECT s."quoteId",s."customerId",s.revision,s.candidate->>'kind' AS kind,
      q."tenantId",q."sourceSnapshot",q.request,q."serviceSnapshots",q."expiresAt" AS "quoteExpiresAt",q."consumedOrderId",
      v."observedAt",s."createdAt" AS "quotedAt",o.id AS "orderId",o."createdAt" AS "orderCreatedAt",s."convertedAt",o."cancelledAt"
    FROM rental_waitlist_selections s JOIN rental_waitlist_observations v ON v."tenantId"=s."tenantId"
      AND v."workspaceId"=s."workspaceId" AND v.id=s."observationId"
    JOIN rental_quotes q ON q."tenantId"=s."tenantId" AND q."workspaceId"=s."workspaceId" AND q.id=s."quoteId"
      AND q."createdAt"=s."createdAt" AND jsonb_typeof(q."serviceSnapshots")='array'
    LEFT JOIN rental_orders o ON o."tenantId"=s."tenantId" AND o."workspaceId"=s."workspaceId"
      AND o.id=s."orderId" AND s."convertedAt"<=${postgresUtc(cutoff)}
    WHERE s."tenantId"=${tenantId} AND s."workspaceId"=${workspaceId} AND s."quoteId" IN (${join(slice.map(row => row.quoteId))})`);
  const byQuote = new Map(rows.map(row => [row.quoteId, row]));
  if (rows.length !== slice.length || byQuote.size !== rows.length) throw changed();
  const cancellations = await readWaitCancellations(tx, actor, rows.flatMap(({ orderId, customerId, cancelledAt }) =>
    orderId && cancelledAt && cancelledAt <= cutoff ? [{ orderId, customerId, cancelledAt }] : []));
  const changes = await readWaitReductions(tx, actor, slice.flatMap(link => link.orderId ? [link.orderId] : []), cutoff);
  if (!changes) throw changed();
  for (const link of slice) {
    const row = byQuote.get(link.quoteId);
    if (!row || row.orderId !== link.orderId || row.observedAt > row.quotedAt || row.quotedAt > cutoff
      || !["original", "reschedule", "location", "substitute"].includes(row.kind)) throw changed();
    if (!row.sourceSnapshot || row.request.customerId !== row.customerId || row.quoteExpiresAt <= row.quotedAt) throw changed();
    assertQuoteReadAccess(row);
    const item: WaitlistConversion = { source: link.intentId ? "intent" : "instant", kind: row.kind,
      observedAt: row.observedAt.toISOString(), quoteId: row.quoteId, quotedAt: row.quotedAt.toISOString(),
      quoteExpiresAt: row.quoteExpiresAt.toISOString(), stage: stage(link), reductions: [] };
    if (link.intentId) {
      if (!row.revision) throw changed();
      item.intentId = link.intentId;
      item.revision = row.revision;
    }
    if (row.orderId) {
      // 后补转单不改变原交易时间。原单可能已经部分撤行甚至整单取消，仍须按原建单时刻验后续事实。
      if (!row.convertedAt || !row.orderCreatedAt || row.orderCreatedAt < row.quotedAt || row.orderCreatedAt > row.convertedAt
        || row.convertedAt > cutoff || row.consumedOrderId !== row.orderId) throw changed();
      item.orderId = row.orderId;
      item.orderCreatedAt = row.orderCreatedAt.toISOString();
      item.convertedAt = row.convertedAt.toISOString();
      item.reductions = changes.get(row.orderId) ?? [];
      if (link.cancelled) {
        if (!row.cancelledAt || row.cancelledAt < row.orderCreatedAt || row.cancelledAt > cutoff) throw changed();
        item.cancelledAt = row.cancelledAt.toISOString();
        item.cancellation = cancellations.get(row.orderId)?.reason ?? "unknown";
      }
    }
    data.items.push(item);
  }
  return data;
}
