/** 关联履历只冻结本次意图和原件摘要。数量、金额及原件权限每次从实际办理域复核。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import type { PurchaseReturnAction, PurchaseReturnCommand, PurchaseReturnEntry, PurchaseHandover, PurchaseRefund } from "./asset-purchase-returns";
import type { PurchaseSource } from "./postgres-purchase-return-source";
import { invalidReturn, originalReturn, purchaseReturnNamespace, type OriginalReturn } from "./purchase-return-policy";
import { requestFingerprint } from "./postgres-idempotency";

type EntryRow = Omit<PurchaseReturnEntry, "recordedAt" | "receiptId" | "reason" | "evidenceReference"> & {
  action: PurchaseReturnAction; recordedAt: Date; exitId: string | null; exitRevision: number | null; rootId: string | null;
  quantity: number | null; originalId: string | null; refundId: string | null; returnId: string | null;
  body: { key: string; fingerprint: string }; requestHash: string; response: unknown;
};
function references(input: PurchaseReturnCommand) {
  return input.action === "handover"
    ? { exitId: input.exitId, exitRevision: input.exitRevision, rootId: input.rootId, quantity: input.quantity,
        originalId: null, refundId: null, returnId: null }
    : { exitId: null, exitRevision: null, rootId: null, quantity: null,
        originalId: input.originalId, refundId: input.refundId, returnId: input.returnId };
}

export async function returnHistory<A extends PurchaseReturnAction>(tx: Tx, source: PurchaseSource, action: A, asOf?: Date) {
  const { tenantId, workspaceId, id: acquisitionId } = source.record;
  const { id: claimId, lineId } = source.claim;
  const rows = await tx.$queryRaw<EntryRow[]>(sql`SELECT p.*, r."requestHash", r.response FROM rental_asset_purchase_returns p
    LEFT JOIN rental_order_idempotency_records r ON r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
      AND r.action=${purchaseReturnNamespace} AND r."idempotencyKey"=p.body->>'key' AND r.status='succeeded' AND r."orderId" IS NULL
    WHERE p."tenantId"=${tenantId} AND p."workspaceId"=${workspaceId} AND p."claimId"=${claimId} AND p.action=${action}
      ${asOf ? sql`AND p."recordedAt"<=${asOf}` : sql``}
    ORDER BY p.revision`);
  const entries = [] as { entry: PurchaseReturnEntry; input: Extract<PurchaseReturnCommand, { action: A }>; fingerprint: string }[];
  for (const [index, row] of rows.entries()) {
    const { recordedBy: actorId, operationId, revision, id, acquisitionRevision } = row;
    const decoded = originalReturn.safeParse(row.response);
    if (!decoded.success) throw invalidReturn();
    const { input } = decoded.data;
    const receipt = { status: "committed", action, claimId, operationId, revision, id };
    const { exitId, exitRevision, rootId, quantity, originalId, refundId, returnId } = row;
    if (row.acquisitionId !== acquisitionId || row.lineId !== lineId || row.claimId !== claimId || row.action !== action
      || row.body?.key !== requestFingerprint([workspaceId, actorId, operationId]) || revision !== index + 1
      || index > 0 && rows[index - 1].recordedAt > row.recordedAt
      || input.action !== action || input.operationId !== operationId || input.expectedRevision !== index || input.lineId !== lineId
      || input.acquisitionId !== acquisitionId || input.acquisitionRevision !== acquisitionRevision
      || !isDeepStrictEqual(references(input), { exitId, exitRevision, rootId, quantity, originalId, refundId, returnId })
      || !isDeepStrictEqual(row.response, { tenantId, workspaceId, actorId, input, receipt })
      || row.requestHash !== requestFingerprint({ tenantId, workspaceId, actorId, claimId, input })) throw invalidReturn();
    const acquired = await source.revision(acquisitionRevision);
    if (Date.parse(acquired) > row.recordedAt.getTime()) throw invalidReturn();
    const entry = { id, revision, operationId, recordedAt: row.recordedAt.toISOString(), recordedBy: actorId,
      acquisitionId, acquisitionRevision, lineId, claimId, receiptId: source.claim.source.id,
      reason: input.reason, evidenceReference: input.evidenceReference };
    entries.push({ entry, input: input as Extract<PurchaseReturnCommand, { action: A }>, fingerprint: row.body.fingerprint });
  }
  return entries;
}

export function verifyReturnFact(row: { entry: PurchaseReturnEntry; fingerprint: string }, fact: PurchaseHandover | PurchaseRefund) {
  if (row.fingerprint !== requestFingerprint({ entry: row.entry, fact })) throw invalidReturn();
}

export async function appendPurchaseReturn(tx: Tx, source: PurchaseSource, actor: string, input: PurchaseReturnCommand,
  fact: PurchaseHandover | PurchaseRefund, lastRecordedAt?: string) {
  const { tenantId, workspaceId } = source.record, claimId = source.claim.id;
  const { acquisitionId, acquisitionRevision, lineId, operationId, action, reason, evidenceReference } = input;
  const id = randomUUID(), revision = input.expectedRevision + 1, recordedAt = new Date().toISOString();
  if (lastRecordedAt && recordedAt < lastRecordedAt || recordedAt < source.record.updatedAt
    || recordedAt < ("handedOverAt" in fact ? fact.handedOverAt : fact.recordedAt)) throw new ConflictException("登记时刻早于原件，请核对时间");
  const entry: PurchaseReturnEntry = { id, revision, operationId, recordedAt, recordedBy: actor,
    acquisitionId, acquisitionRevision, lineId, claimId, receiptId: source.claim.source.id, reason, evidenceReference };
  const body = { key: requestFingerprint([workspaceId, actor, operationId]), fingerprint: requestFingerprint({ entry, fact }) };
  const { exitId, exitRevision, rootId, quantity, originalId, refundId, returnId } = references(input);
  const count = await tx.$executeRaw(sql`INSERT INTO rental_asset_purchase_returns
    (id,"tenantId","workspaceId","acquisitionId","acquisitionRevision","lineId","claimId",action,revision,"operationId","recordedBy",
     "recordedAt","exitId","exitRevision","rootId",quantity,"originalId","refundId","returnId",body)
    VALUES (${id},${tenantId},${workspaceId},${acquisitionId},${acquisitionRevision},${lineId},${claimId},${action},${revision},
      ${operationId},${actor},${new Date(recordedAt)},${exitId},${exitRevision},${rootId},${quantity},${originalId},${refundId},${returnId},
      CAST(${JSON.stringify(body)} AS JSONB)) ON CONFLICT DO NOTHING`);
  if (count !== 1) throw new ConflictException("采购退回修订已变化或本笔原件已关联，请核对原操作");
  return { id, revision };
}

export async function verifyRejectedReturn(tx: Tx, original: OriginalReturn) {
  const { tenantId, workspaceId, actorId, input, receipt } = original;
  const { claimId, operationId } = receipt;
  const rows = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action=${purchaseReturnNamespace}
      AND "idempotencyKey"=${requestFingerprint([workspaceId, actorId, operationId])} AND status='succeeded' AND "orderId" IS NULL
      AND "requestHash"=${requestFingerprint({ tenantId, workspaceId, actorId, claimId, input })}
      AND response=CAST(${JSON.stringify(original)} AS JSONB)
      AND NOT EXISTS (SELECT 1 FROM rental_asset_purchase_returns WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
        AND "recordedBy"=${actorId} AND "operationId"=${operationId})`);
  return rows.length === 1;
}
