/** 合作方已签退且租户、空间已锁时，沿原接收移交序列号。新档先停用，取得与权属另核。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { PARTNER_RECEIVE, type PartnerHandover, type PartnerInput } from "./partner-assets";
import type { PartnerActor, PartnerRecord, PartnerScope } from "./postgres-partner-storage";
import { normalizedRentalAttributeValue } from "./category-attributes";

export interface AssetReentry {
  originalId: string; exitId: string; assetNo: string; serialNo: string; groupId: string; locationId: string;
  actorId: string; reason: string;
}
const conflict = () => new ConflictException("请核对同一实物的原序列号、签收记录和再次入库依据");

export function canReenter(actor: PartnerActor) {
  return actor.canManage && actor.has(PARTNER_RECEIVE) && actor.has("rental-core:asset:manage")
    && (actor.has("rental-core:catalog:view") || actor.has("rental-core:catalog:manage"));
}

export async function prepareAssetReentry(tx: RentalCoreFactTransaction, actor: PartnerActor, record: PartnerRecord,
  input: PartnerInput<"reenter">, handovers: PartnerHandover[]): Promise<AssetReentry> {
  if (!canReenter(actor)) throw new ForbiddenException("再次入库需要合作管理、接收及资产管理权限");
  const { tenantId, workspaceId } = actor;
  const original = record.receipts.find(row => row.id === input.receiptId);
  const exit = handovers.find(row => row.receiptId === input.receiptId && row.exitId === input.returnExitId);
  if (record.status !== "active" || !original || original.target.kind !== "asset" || !exit || exit.awaitingAcknowledgement
    || exit.exitRevision !== input.exitRevision || exit.quantity !== 1 || exit.remainingQuantity || exit.type !== "return_to_owner"
    || !actor.covers([exit.sourceLocationId, exit.locationId, record.locationId])) throw conflict();
  const [used] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_partner_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND (action='receive' AND body#>>'{input,replacesReceiptId}'=${input.receiptId}
        OR action IN ('return','terminate') AND EXISTS (SELECT 1 FROM jsonb_array_elements(body#>'{input,ownershipChanges}') item
          WHERE item->>'exitId'=${exit.exitId})) LIMIT 1`);
  if (used) throw conflict();
  return { originalId: original.target.id, exitId: exit.exitId, assetNo: input.assetNo, serialNo: input.serialNo,
    groupId: record.itemGroupId, locationId: record.locationId, actorId: actor.userId, reason: input.reason };
}

/** 只释放该原件的序列号占用，其他唯一字段仍按原品类核对。后续建档失败时同事务回滚。 */
export async function transferSerialClaim(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string, ref: AssetReentry) {
  const where = { tenantId, workspaceId, id: ref.originalId, itemGroupId: ref.groupId };
  const moved = await tx.rentalAsset.updateMany({ where: { ...where, status: "DISABLED", serialNo: ref.serialNo },
    data: { serialNo: null } });
  if (moved.count !== 1) throw conflict();
  const normalizedValue = normalizedRentalAttributeValue(ref.serialNo);
  if (!normalizedValue) throw conflict();
  await tx.rentalAttributeUniqueValue.deleteMany({ where: { tenantId, workspaceId, entityType: "asset", entityId: ref.originalId,
    fieldCode: "serialNo", normalizedValue } });
}

export async function recordAssetReentry(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  ref: AssetReentry, successorId: string) {
  const count = await tx.$executeRaw(sql`INSERT INTO rental_asset_reentries
    ("tenantId", "workspaceId", "exitId", "originalId", "successorId", "serialNo")
    VALUES (${tenantId}, ${workspaceId}, ${ref.exitId}, ${ref.originalId}, ${successorId}, ${ref.serialNo}) ON CONFLICT DO NOTHING`);
  if (count !== 1) throw conflict();
}

/** 一次取出当前可见档案的前后关系。再次转手的中间档同时有入库依据和已归档的序列号。 */
export async function assetReentryFacts(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, tenantId: string, workspaceId: string,
  ids: string[]) {
  type Link = { originalId: string; successorId: string; exitId: string; serialNo: string };
  const facts = new Map<string, { archivedSerialNo?: string; reentryExitId?: string; originalId?: string }>();
  if (!ids.length) return facts;
  const rows = await tx.$queryRaw<Link[]>(sql`WITH requested AS (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS jsonb)) id)
    SELECT "originalId", "successorId", "exitId", "serialNo" FROM rental_asset_reentries
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND ("originalId" IN (SELECT id FROM requested) OR "successorId" IN (SELECT id FROM requested))`);
  for (const row of rows) {
    facts.set(row.originalId, { ...facts.get(row.originalId), archivedSerialNo: row.serialNo });
    facts.set(row.successorId, { ...facts.get(row.successorId), reentryExitId: row.exitId, originalId: row.originalId });
  }
  return facts;
}

export async function assertPartnerAssetContinuation(tx: RentalCoreFactTransaction, scope: PartnerScope,
  originalId: string, successorId: string, exitId: string) {
  const { tenantId, workspaceId } = scope;
  const rows = await tx.rentalAsset.findMany({ where: { tenantId, workspaceId, id: { in: [originalId, successorId] } },
    select: { id: true, status: true, serialNo: true } });
  const before = rows.find(row => row.id === originalId), after = rows.find(row => row.id === successorId);
  if (!before || !after || before.status !== "DISABLED" || originalId === successorId) throw conflict();
  const facts = await assetReentryFacts(tx, tenantId, workspaceId, [originalId, successorId]);
  const archived = facts.get(originalId)?.archivedSerialNo, next = facts.get(successorId);
  if (!before.serialNo && !archived && !after.serialNo && !next) return;
  if (before.serialNo || !archived || archived !== after.serialNo || next?.reentryExitId !== exitId || next.originalId !== originalId) throw conflict();
}

/** 原件再次入库先保留停用。原协议已按同一交接核过取得、权属，才允许走正常启用。 */
export async function assertReentryReady(tx: RentalCoreFactTransaction, tenantId: string, workspaceId: string,
  id: string, exitId: string) {
  const [relation] = await tx.$queryRaw<{ id: string }[]>(sql`SELECT e.id FROM rental_partner_events e
    JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId" AND i."workspaceId"=e."workspaceId"
      AND i.action='partner_agreement.command' AND i."idempotencyKey"=e."operationKey" AND i.status='succeeded'
      AND i."requestHash"=e."requestHash" AND i.response->>'eventId'=e.id AND i."orderId" IS NULL
    CROSS JOIN LATERAL jsonb_array_elements(e.body#>'{input,ownershipChanges}') item
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.action IN ('return','terminate')
      AND item->>'exitId'=${exitId} AND item#>>'{target,kind}'='asset' AND item#>>'{target,id}'=${id} LIMIT 1`);
  if (!relation) throw new ConflictException("请先按原协议核定再次入库实物的取得和权属");
}
