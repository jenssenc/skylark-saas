/** 回收改约只保留原分批实收产生的待审逾期建议。沿原成功收据与实收处置核来源，确认时复核同一份依据。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import type { RentalOrder, RentalOrderFeeReview } from "./contracts";
import type { RentalCoreFactTransaction } from "./core-fact-storage";

const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const intakeProof = z.array(z.object({ id: z.string().min(1), allocationId: z.string().min(1), batch: z.string().min(1),
  quantity: z.number().int().positive(), returnedAt: instant, receivedAt: instant, recordedAt: instant }).strict()).min(1)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length
    && new Set(rows.map(row => row.allocationId)).size === rows.length);

export async function readCollectionAppointmentFeeBasis(tx: Pick<RentalCoreFactTransaction, "$queryRaw">,
  workspaceId: string, order: RentalOrder, reviews: RentalOrderFeeReview[]) {
  if (!reviews.length) return undefined;
  const wanted = reviews.map(review => {
    if (!review.sourceId?.startsWith("return:") || review.sourceId.length <= 7)
      throw new ConflictException("原逾期建议缺少分批归还来源，请先核对原操作");
    return { id: review.id, batch: review.sourceId.slice(7), review };
  });
  const rows = await tx.$queryRaw<Array<{ reviewId: string; receiptId: string; action: string; requestHash: string;
    updatedAt: string; receiptRecordedAt: string; inspectionId: string | null; inspectionAt: string | null;
    observedAt: Date; received: unknown }>>(sql`
    SELECT w.id AS "reviewId",r.id AS "receiptId",r.action,r."requestHash",o.snapshot->>'updatedAt' AS "updatedAt",
      to_char(r."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "receiptRecordedAt",
      i.id AS "inspectionId",to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "inspectionAt",
      clock_timestamp()::timestamptz(3) AS "observedAt",intake.received
    FROM jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) w(id text,batch text,review jsonb)
    JOIN rental_order_idempotency_records r ON r."tenantId"=${order.tenantId} AND r."workspaceId"=${workspaceId}
      AND r."orderId"=${order.id} AND r.status='succeeded' AND r.action IN ('order.partial-return','order.inspection')
    CROSS JOIN LATERAL (SELECT CASE WHEN r.action='order.inspection' THEN r.response->'order' ELSE r.response END AS snapshot) o
    LEFT JOIN rental_inspection_records i ON i."tenantId"=r."tenantId" AND i."workspaceId"=r."workspaceId"
      AND i."orderId"=r."orderId" AND i.id=r.response#>>'{inspection,id}' AND i.stage='return'
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id',d.id,'allocationId',a.id,'batch',d."returnBatchKey",'quantity',d.quantity,
        'returnedAt',a.metadata#>>'{returnReceipt,returnedAt}',
        'receivedAt',to_char(d."receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'recordedAt',to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY d.id) AS received
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.snapshot->'allocations')='array' THEN o.snapshot->'allocations' END) frozen
      JOIN rental_allocations a ON a."orderId"=r."orderId" AND a.id=frozen->>'id' AND a.status='returned'
        AND frozen->>'orderId'=a."orderId" AND frozen->>'status'='returned' AND frozen->'quantity'=to_jsonb(a.quantity)
        AND frozen->>'orderLineId'=a."orderLineId" AND frozen->>'itemGroupId'=a."itemGroupId"
        AND (frozen->>'assetId') IS NOT DISTINCT FROM a."assetId"
        AND frozen#>'{metadata,returnReceipt}'=a.metadata->'returnReceipt'
        AND frozen#>'{metadata,pickupReceipt}'=a.metadata->'pickupReceipt'
      JOIN rental_reservations held ON held."tenantId"=r."tenantId" AND held."workspaceId"=r."workspaceId"
        AND held."orderId"=a."orderId" AND held."orderLineId"=a."orderLineId" AND held."itemGroupId"=a."itemGroupId"
        AND (a.metadata->>'reservationId' IS NULL OR a.metadata->>'reservationId'=held.id)
      JOIN rental_stock_dispositions d ON d."tenantId"=r."tenantId" AND d."workspaceId"=r."workspaceId" AND d."orderId"=a."orderId"
        AND d."dedupeKey"=concat(d."returnBatchKey",':',held.id,':',a.id) AND d."returnBatchKey"=a.metadata#>>'{returnReceipt,batchId}'
        AND d."returnBatchKey"=w.batch
        AND d.quantity=a.quantity AND d."itemGroupId"=a."itemGroupId" AND d."assetId" IS NOT DISTINCT FROM a."assetId"
        AND d."locationId"=${order.returnLocationId ?? order.fulfillmentLocationId}
      WHERE a.metadata#>'{returnReceipt,quantity}'=to_jsonb(a.quantity)
        AND a.metadata#>>'{returnReceipt,orderLineId}'=a."orderLineId" AND d."receivedAt"<=d."createdAt"
        AND (r.action='order.partial-return' AND d."inspectionId" IS NULL
          OR r.action='order.inspection' AND i.id IS NOT NULL AND d."inspectionId"=i.id
            AND i."createdAt"<=d."receivedAt" AND r.response#>>'{inspection,stage}'='return'
            AND r.response#>>'{inspection,orderId}'=r."orderId" AND r.response#>>'{inspection,tenantId}'=r."tenantId"
            AND r.response#>>'{inspection,createdAt}'=to_char(i."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ) intake
    WHERE o.snapshot->>'id'=r."orderId" AND o.snapshot->>'tenantId'=r."tenantId" AND o.snapshot->>'status'='renting'
      AND o.snapshot->>'quoteId'=${order.quoteId} AND o.snapshot->>'currency'=${order.currency ?? null}
      AND (o.snapshot->>'customerId') IS NOT DISTINCT FROM ${order.customerId ?? null}
      AND o.snapshot->'ruleSnapshot'=${JSON.stringify(order.ruleSnapshot)}::jsonb
      AND (SELECT count(*)=1 AND bool_and(original=w.review)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.snapshot->'feeReviews')='array' THEN o.snapshot->'feeReviews' END) original
        WHERE original->>'id'=w.id) AND intake.received IS NOT NULL
      AND jsonb_array_length(intake.received)=(SELECT count(*)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.snapshot->'allocations')='array' THEN o.snapshot->'allocations' END) expected
        WHERE expected#>>'{metadata,returnReceipt,batchId}'=w.batch)
      AND (r.action='order.inspection' OR r."idempotencyKey"=w.batch
        OR r."idempotencyKey"=concat('order.partial-return:',r."orderId",':',w.batch))
    ORDER BY w.id,r.id`);
  const byId = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    if (byId.has(row.reviewId)) throw new ConflictException("原分批逾期建议的创建收据不唯一，请先核对原归还操作");
    byId.set(row.reviewId, row);
  }
  return reviews.map(review => {
    const source = byId.get(review.id), at = Date.parse(source?.updatedAt ?? "");
    const recordedAt = Date.parse(source?.receiptRecordedAt ?? "");
    const reviewAt = Date.parse(review.createdAt), currentAt = Date.parse(order.updatedAt);
    const inspectionAt = source?.inspectionAt === null ? undefined : Date.parse(source?.inspectionAt ?? "");
    const received = intakeProof.safeParse(source?.received).data;
    if (!source || !/^[a-f0-9]{64}$/u.test(source.requestHash) || !Number.isFinite(at)
      || !Number.isFinite(recordedAt) || !Number.isFinite(source.observedAt?.getTime())
      || at > recordedAt || recordedAt > source.observedAt.getTime()
      || !Number.isFinite(reviewAt) || !Number.isFinite(currentAt) || at > currentAt || reviewAt > at || !received
      || source.action === "order.inspection" && (!source.inspectionId || inspectionAt === undefined
        || !Number.isFinite(inspectionAt) || inspectionAt > reviewAt)
      || received.some(row => Date.parse(row.returnedAt) > Date.parse(row.receivedAt)
        || Date.parse(row.returnedAt) > at || Date.parse(row.receivedAt) > Date.parse(row.recordedAt)
        || Date.parse(row.recordedAt) > recordedAt
        || (source.action === "order.inspection" ? at > Date.parse(row.receivedAt) : Date.parse(row.recordedAt) > reviewAt)))
      throw new ConflictException("原分批逾期建议缺少成功归还收据或实收依据，请先核对原操作；本次不审核或重算费用");
    // 检查先冻结订单版本，再写实收处置，最后登记成功收据；处置上界必须取同一原收据的登记时点。
    const { observedAt: _observedAt, ...original } = source;
    // 仅有请求头时实物批号另生成。原动作号核创建收据，实物仍沿其自己的归还批号和处置键。
    return { review: structuredClone(review), ...original, received };
  }).sort((a, b) => a.review.id.localeCompare(b.review.id));
}
