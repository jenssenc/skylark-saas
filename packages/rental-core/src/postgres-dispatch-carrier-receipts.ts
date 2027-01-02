/** 验签入账、原号恢复和完整轨迹查询共用同一份承运观察收据。只核原件，不能据此产生实物交接。 */
import { sqltag as sql } from "@prisma/client/runtime/library";
import { z } from "zod";
import { assetProfileId as id } from "./asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";
import type { DispatchTx } from "./transport-dispatch-access";
import type { DispatchCarrierBinding } from "./transport-dispatch-adapters";
import { dispatchCarrierEvent, dispatchExternalProvider, dispatchExternalTime, type DispatchCarrierEvent } from "./transport-dispatch-external";

const text = z.string().trim().min(1).max(191);
export const verifiedDispatchCarrierCallback = z.object({ tenantId: id, workspaceId: id, locationId: id, orderId: id,
  provider: dispatchExternalProvider, integrationId: text, bindingId: id, externalOrderId: text,
  direction: z.enum(["outbound", "collection"]), event: dispatchCarrierEvent }).strict();
export const dispatchCarrierReceipt = z.object({ status: z.literal("recorded"), receiptId: z.string().regex(/^[a-f0-9]{64}$/u),
  provider: dispatchExternalProvider, eventId: text, orderId: id,
  direction: verifiedDispatchCarrierCallback.shape.direction, receivedAt: dispatchExternalTime, review: z.literal("original_order") }).strict();
const originalSource = verifiedDispatchCarrierCallback.extend({ originalOperationId: text });
const observationRecord = z.object({ receipt: dispatchCarrierReceipt, source: originalSource }).strict();
export const carrierObservationKey = (source: z.infer<typeof originalSource>) => requestFingerprint([source.tenantId, source.workspaceId,
  source.provider, source.integrationId, source.bindingId, source.orderId, source.direction, source.event.eventId]);
export const CARRIER_OBSERVATION_ACTION = "rental.dispatch.carrier-observation";

type ReceiptRow = { orderId: string | null; idempotencyKey: string; status: string; requestHash: string; response: unknown };
type OrderScope = Pick<DispatchCarrierBinding, "tenantId" | "workspaceId" | "orderId">;

export function verifiedCarrierReceipt(row: ReceiptRow, order: OrderScope, now: number) {
  const record = observationRecord.safeParse(row.response).data;
  if (!record || row.status !== "succeeded" || row.orderId !== order.orderId) return;
  const { receipt, source } = record;
  if (source.tenantId !== order.tenantId || source.workspaceId !== order.workspaceId || source.orderId !== order.orderId
    || carrierObservationKey(source) !== row.idempotencyKey || requestFingerprint(source) !== row.requestHash
    || receipt.receiptId !== row.idempotencyKey || receipt.orderId !== source.orderId || receipt.provider !== source.provider
    || receipt.direction !== source.direction || receipt.eventId !== source.event.eventId
    || Date.parse(receipt.receivedAt) < Date.parse(source.event.occurredAt) || Date.parse(receipt.receivedAt) > now) return;
  return record;
}

/** 去返程可同号。只排除两侧都明确为反方向的收据；同向多出一条就足以证明供应方本次轨迹不完整。 */
export async function coversCarrierReceipts(tx: DispatchTx, binding: DispatchCarrierBinding,
  events: ReadonlyMap<string, DispatchCarrierEvent>, now: number) {
  const opposite = binding.direction === "outbound" ? "collection" : "outbound";
  const rows = await tx.$queryRaw<ReceiptRow[]>(sql`SELECT "orderId", "idempotencyKey", status, "requestHash", response
    FROM rental_order_idempotency_records
    WHERE "tenantId"=${binding.tenantId} AND "workspaceId"=${binding.workspaceId} AND "orderId"=${binding.orderId}
      AND action=${CARRIER_OBSERVATION_ACTION}
      AND (response#>>'{source,direction}'=${opposite} AND response#>>'{receipt,direction}'=${opposite}) IS NOT TRUE
    LIMIT ${events.size + 1}`);
  if (rows.length > events.size) return false;
  for (const row of rows) {
    const source = verifiedCarrierReceipt(row, binding, now)?.source;
    if (!source || source.direction !== binding.direction || source.locationId !== binding.locationId
      || source.provider !== binding.provider || source.integrationId !== binding.integrationId || source.bindingId !== binding.id
      || source.originalOperationId !== binding.originalOperationId || source.externalOrderId !== binding.externalOrderId) return false;
    const event = events.get(source.event.eventId);
    if (!event || event.status !== source.event.status || event.occurredAt !== source.event.occurredAt) return false;
  }
  return true;
}
