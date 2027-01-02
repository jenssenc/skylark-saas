/** 同批回读已成功的原配送改约。只消费原订单变更和同事务收据，旧路线按当时时点取原地址与服务。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { requestFingerprint } from "./postgres-idempotency";
import { orderChangeReceipt } from "./postgres-order-change-receipt";
import { redactDeliveryAddressPhone } from "./delivery-address-privacy";
import { DELIVERY_APPOINTMENT_APPLY, deliveryAppointmentPlanHash, type DeliveryAppointmentSnapshot,
  type OrderDeliveryAppointmentPlan } from "./order-delivery-appointment";
import { dispatchAppointmentConfirmation } from "./transport-dispatch-appointment";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";

// 先核遍历所需的原发生项形状，再用完整原文核摘要；损坏快照沿待核返回。
const serviceIdentities = z.array(z.object({ occurrenceId: z.string().min(1), serviceType: z.string().min(1),
  appointmentChangeId: z.string().min(1).optional() })).refine(rows => new Set(rows.map(row => row.occurrenceId)).size === rows.length);
const changedIdentities = z.array(z.string().min(1)).refine(ids => new Set(ids).size === ids.length);

export interface DispatchAppointmentVersion {
  id: string;
  effectiveAt: number;
  before: DeliveryAppointmentSnapshot;
  after: DeliveryAppointmentSnapshot;
  changedOccurrenceIds: string[];
}

export function dispatchAppointmentOperationKey(actor: Pick<DispatchActor, "workspaceId" | "audience" | "userId">, operationId: string) {
  return requestFingerprint([actor.workspaceId, actor.audience, actor.userId, operationId]);
}

export async function readDispatchAppointments(tx: Pick<DispatchTx, "$queryRaw">, actor: Pick<DispatchActor, "tenantId" | "workspaceId">, ids: string[]) {
  const result = new Map<string, DispatchAppointmentVersion[] | null>();
  if (!ids.length) return result;
  // 调度读事务使用一致快照，本人进度和改约另持原单锁。先取本页变更的原键，避免逐页解开全空间的订单收据。
  const scope = sql`c."tenantId"=${actor.tenantId} AND c."workspaceId"=${actor.workspaceId} AND c.type='delivery_appointment'
    AND c."orderId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
  const changes = await tx.$queryRaw<{ requestedBy: string; idempotencyKey: string }[]>(sql`
    SELECT c."requestedBy",c."idempotencyKey" FROM rental_order_changes c WHERE ${scope}`);
  if (!changes.length) return result;
  // 原变更只存经办人和操作号。按两个正式受众定位候选，实际受众和完整原响应在下方逐份核验。
  const keys = changes.flatMap(({ requestedBy, idempotencyKey }) => (["operator", "staff"] as const).map(audience =>
    dispatchAppointmentOperationKey({ workspaceId: actor.workspaceId, audience, userId: requestedBy }, idempotencyKey)));
  // 自由文本客户没有会员号。仅在原单和原结果都缺该号时，给共用原件校验一个相同的局部比较值。
  const response = sql`(CASE WHEN o."customerId" IS NULL AND r.response#>>'{result,order,customerId}' IS NULL
    THEN jsonb_set(r.response->'result','{order,customerId}','""'::jsonb) ELSE r.response->'result' END)`;
  const rows = await tx.$queryRaw<Array<{ id: string; orderId: string; appliedAt: Date; beforeSnapshot: unknown;
    afterSnapshot: unknown; diff: unknown; request: unknown; response: unknown; requestHash: string | null;
    idempotencyKey: string | null; verified: boolean | null }>>(sql`
    WITH receipts AS MATERIALIZED (
      SELECT r."idempotencyKey",r."requestHash",r.status,r."orderId",r.response,r.response#>>'{result,change,id}' AS "changeId"
      FROM rental_order_idempotency_records r
      WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId} AND r.action=${DELIVERY_APPOINTMENT_APPLY}
        AND r."idempotencyKey" IN (SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))
    )
    SELECT c.id,c."orderId",c."appliedAt",c."beforeSnapshot",c."afterSnapshot",c.diff,c.request,
      jsonb_build_object('actorId',r.response->'actorId','audience',r.response->'audience','request',r.response->'request',
        'plan',r.response->'plan','receipt',r.response->'receipt') AS response,r."requestHash",r."idempotencyKey",
      (r.status='succeeded' AND r."orderId" IS NULL AND ${orderChangeReceipt(response, sql`COALESCE(o."customerId",'')`, sql`o."quoteId"`)}
        AND c."requestedBy"=r.response->>'actorId' AND c."appliedBy"=c."requestedBy"
        AND c."idempotencyKey"=r.response#>>'{request,operationId}'
        AND r.response#>>'{plan,originalQuoteId}'=o."quoteId" AND c.diff#>>'{deliveryAppointment,originalQuoteId}'=o."quoteId"
        AND c."refundAmount"=0 AND c."additionalAmount"=0 AND c."depositDelta"=0 AND c."preAuthDelta"=0) AS verified
    FROM rental_order_changes c JOIN rental_orders o ON o.id=c."orderId" AND o."tenantId"=c."tenantId" AND o."workspaceId"=c."workspaceId"
    LEFT JOIN receipts r ON r."changeId"=c.id
    WHERE ${scope}
    ORDER BY c."orderId",c.sequence,c.id`);
  for (const row of rows) {
    if (result.get(row.orderId) === null) continue;
    const saved = row.response as { actorId?: string; audience?: string; request?: unknown; plan?: OrderDeliveryAppointmentPlan;
      receipt?: { status?: string; orderId?: string; operationId?: string; changeId?: string; updatedAt?: string } } | null;
    const request = dispatchAppointmentConfirmation.safeParse(saved?.request).data;
    const plan = saved?.plan;
    const diff = row.diff as { deliveryAppointment?: { version?: number; previewHash?: string; sourceHash?: string; previousChangeId?: string | null } } | null;
    const versions = result.get(row.orderId) ?? [];
    const previous = versions.at(-1);
    const at = row.appliedAt?.getTime();
    if (!row.verified || !request || !plan || !serviceIdentities.safeParse(plan.serviceSnapshots).success
      || !serviceIdentities.safeParse(plan.before?.serviceSnapshots).success || !changedIdentities.safeParse(plan.changedOccurrenceIds).success
      || plan.changeId !== row.id || !saved?.actorId || !Number.isFinite(at)
      || saved.audience !== "operator" && saved.audience !== "staff"
      || row.idempotencyKey !== dispatchAppointmentOperationKey({ workspaceId: actor.workspaceId, audience: saved.audience,
        userId: saved.actorId }, request.operationId)
      || saved.receipt?.status !== "committed" || saved.receipt.orderId !== row.orderId || saved.receipt.changeId !== row.id
      || saved.receipt.operationId !== request.operationId || saved.receipt.updatedAt !== row.appliedAt.toISOString()
      || request.orderId !== row.orderId || request.previewHash !== plan.hash || requestFingerprint(request) !== row.requestHash
      || requestFingerprint({ ...request, type: "delivery_appointment" }) !== requestFingerprint(row.request)
      || diff?.deliveryAppointment?.version !== 1 || diff.deliveryAppointment.previewHash !== plan.hash
      || diff.deliveryAppointment.sourceHash !== plan.sourceHash || plan.previousChangeId !== (previous?.id ?? null)
      || diff.deliveryAppointment.previousChangeId !== plan.previousChangeId
      || previous && (previous.id === row.id || previous.effectiveAt >= at)
      || plan.collectionAt !== undefined && (!z.string().datetime({ offset: true }).safeParse(plan.collectionAt).success
        || !Number.isFinite(Date.parse(plan.collectionAt)) || Date.parse(plan.collectionAt) <= at
        || plan.changedOccurrenceIds.length > 0 || plan.serviceSnapshots.some(service => service.serviceType === "delivery")
        || requestFingerprint(plan.before.deliveryAddressSnapshot) !== requestFingerprint(plan.deliveryAddressSnapshot ?? null)
        || requestFingerprint(plan.before.serviceSnapshots) !== requestFingerprint(plan.serviceSnapshots))
      || plan.before.collectionAt !== undefined && !z.string().datetime({ offset: true }).safeParse(plan.before.collectionAt).success
      || !Number.isFinite(Date.parse(plan.expiresAt)) || at >= Date.parse(plan.expiresAt)) {
      result.set(row.orderId, null); continue;
    }
    const { hash, expiresAt: _expiry, ...basis } = plan;
    const after = { ...plan.before, deliveryAddressSnapshot: plan.deliveryAddressSnapshot ?? null,
      serviceSnapshots: plan.serviceSnapshots, updatedAt: row.appliedAt.toISOString(),
      ...(plan.collectionAt !== undefined && { collectionAt: plan.collectionAt }) };
    if (hash !== deliveryAppointmentPlanHash(basis)
      || requestFingerprint(redactDeliveryAddressPhone(plan.before)) !== requestFingerprint(row.beforeSnapshot)
      || requestFingerprint(redactDeliveryAddressPhone(after)) !== requestFingerprint(row.afterSnapshot)) {
      result.set(row.orderId, null); continue;
    }
    if (previous && requestFingerprint([previous.after.deliveryAddressSnapshot, previous.after.serviceSnapshots, previous.after.collectionAt ?? null])
      !== requestFingerprint([plan.before.deliveryAddressSnapshot, plan.before.serviceSnapshots, plan.before.collectionAt ?? null])
      || !previous && plan.before.collectionAt !== undefined) {
      result.set(row.orderId, null); continue;
    }
    versions.push({ id: row.id, effectiveAt: at, before: plan.before, after, changedOccurrenceIds: plan.changedOccurrenceIds });
    result.set(row.orderId, versions);
  }
  return result;
}
