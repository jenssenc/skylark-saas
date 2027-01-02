/** 采购退回沿确认凭证和原接收关联核对。无论当前行或指定历史修订，均先执行原对象 ACL。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { ACQUISITION_ACTIONS, AssetAcquisitionSchema, type AssetAcquisition } from "./asset-acquisitions";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import { invalidReturn } from "./purchase-return-policy";
import { requestFingerprint } from "./postgres-idempotency";

/** 说明、附件及无关行仍能更正。原接收行、供应方和金额依据不得随着后续正文漂移。 */
function purchaseBasis(record: AssetAcquisition, claimId: string) {
  const { supplierName, sourceReference, source, currency, occurredAt, lines } = record.fields;
  const claim = record.links.find(link => link.id === claimId);
  const line = lines.find(row => row.id === claim?.lineId);
  if (record.status !== "confirmed" || source !== "purchased" || claim?.status !== "active" || !line?.unit || line.amount === null)
    throw new ConflictException("采购退回须有已确认的自购凭证、计量单位和有效原接收行");
  return { supplierName, sourceReference, source, currency, occurredAt, claim, line: { ...line, unit: line.unit, note: null } };
}

export async function assertPurchaseSourcesRetained(tx: RentalCoreFactTransaction, before: AssetAcquisition, after: AssetAcquisition) {
  const rows = await tx.$queryRaw<{ claimId: string }[]>(sql`SELECT DISTINCT "claimId" FROM rental_asset_purchase_returns
    WHERE "tenantId"=${before.tenantId} AND "workspaceId"=${before.workspaceId} AND "acquisitionId"=${before.id}`);
  for (const { claimId } of rows) {
    if (!isDeepStrictEqual(purchaseBasis(before, claimId), purchaseBasis(after, claimId)))
      throw new ConflictException("已有采购退回原件，不能覆盖取得行、接收份额或供应方依据");
  }
}

export async function purchaseSource<Tx extends RentalCoreFactTransaction>(tx: Tx, documents: RentalAssetAcquisitionRepository<Tx>,
  tenantId: string, claimId: string, lock: boolean) {
  const document = await documents.receiptCostDocument(tx, tenantId, claimId, lock);
  const { record, claim } = document, { workspaceId, id } = record;
  const basis = purchaseBasis(record, claimId);
  const { line } = basis;
  await documents.verifyCostReceipt(tx, record, claim, lock);
  const totals = await tx.$queryRaw<{ total: bigint }[]>(sql`SELECT SUM(quantity) AS total FROM rental_asset_acquisition_claims
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "sourceType"=${claim.source.type}
      AND "sourceId"=${claim.source.id} AND status='active'`);
  const receivedQuantity = record.links.filter(row => row.lineId === line.id && row.status === "active")
    .reduce((sum, row) => sum + row.quantity, 0);
  if (totals.length !== 1 || totals[0].total < claim.quantity || totals[0].total > claim.source.quantity
    || receivedQuantity > line.quantity || claim.quantity > receivedQuantity) throw invalidReturn();

  // 关联及确认可能早于最近五十条。按事件找原修订，不能从当前数量、批次标签或供应方名称猜测。
  const events = await tx.$queryRaw<{ revision: number; action: string }[]>(sql`SELECT revision,body->>'action' AS action
    FROM rental_asset_acquisition_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "acquisitionId"=${id}
      AND (body->>'action'='confirm' OR (body->>'action'='link' AND body#>>'{after,links,-1,id}'=${claimId}))
    ORDER BY revision LIMIT 3`);
  if (events.length !== 2 || events[0].action !== "confirm" || events[1].action !== "link") throw invalidReturn();
  const checked = new Map<number, AssetAcquisition>();
  const readRevision = async (number: number) => {
    const known = checked.get(number);
    if (known) return known;
    const event = await document.revisionEvent(number);
    const { action, after, operationId, before } = event, actorId = after.updatedBy;
    if (!ACQUISITION_ACTIONS.includes(action) || !before || !AssetAcquisitionSchema.safeParse(before).success
      || before.id !== id || before.revision !== number - 1
      || before.workspaceId !== workspaceId || before.tenantId !== tenantId || after.createdBy !== record.createdBy
      || before.createdBy !== after.createdBy || before.createdAt !== after.createdAt || after.createdAt !== record.createdAt
      || !Number.isFinite(Date.parse(before.updatedAt)) || Date.parse(before.updatedAt) > Date.parse(after.updatedAt)
      || after.confirmedAt !== record.confirmedAt || after.confirmedBy !== record.confirmedBy || after.status !== "confirmed"
      || number === record.revision && !isDeepStrictEqual(after, record)) throw invalidReturn();
    if (number === events[0].revision) {
      if (action !== "confirm" || before.status !== "pending_review" || after.confirmedBy !== actorId
        || after.updatedAt !== after.confirmedAt || !isDeepStrictEqual(before.fields, after.fields)) throw invalidReturn();
    } else {
      if (number < events[1].revision || before.status !== "confirmed" || before.confirmedBy !== after.confirmedBy
        || before.confirmedAt !== after.confirmedAt || !isDeepStrictEqual(after.links.find(item => item.id === claimId), claim)) throw invalidReturn();
      if (number === events[1].revision && (action !== "link" || actorId !== claim.recordedBy || after.updatedAt !== claim.recordedAt
        || !isDeepStrictEqual(after.links, [...before.links, claim]) || !isDeepStrictEqual(before.fields, after.fields))) throw invalidReturn();
    }
    const receipt = { status: "committed", operationId, action, id, revision: number };
    const result = { tenantId, workspaceId, actorId, id, receipt };
    const rows = await tx.$queryRaw<{ requestHash: string }[]>(sql`SELECT "requestHash" FROM rental_order_idempotency_records
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId" IS NULL AND status='succeeded'
        AND action=${"asset_acquisition." + action} AND "idempotencyKey"=${requestFingerprint([workspaceId, actorId, operationId])}
        AND response=CAST(${JSON.stringify(result)} AS JSONB)`);
    if (rows.length !== 1 || !/^[a-f0-9]{64}$/u.test(rows[0].requestHash)) throw invalidReturn();
    if (number === events[0].revision || number === events[1].revision) {
      const input = { operationId, expectedRevision: number - 1, confirmed: true, reason: event.reason,
        ...(action === "link" && { lineId: line.id, sourceType: claim.source.type, sourceId: claim.source.id, quantity: claim.quantity }) };
      if (rows[0].requestHash !== requestFingerprint({ tenantId, workspaceId, actorId, id, action, input })) throw invalidReturn();
    }
    checked.set(number, after);
    return after;
  };
  // 旧凭证允许在首次挂成本、批次或退回前补单位和更正商业字段。确认与接收核原动作，
  // 只有被实际用作依据的修订才要求与当前商业字段一致，且必须已经包含该笔有效接收。
  const revision = async (number: number) => {
    if (number < events[1].revision) throw invalidReturn();
    const after = await readRevision(number);
    if (!isDeepStrictEqual(basis, purchaseBasis(after, claimId))) throw invalidReturn();
    return after.updatedAt;
  };
  await readRevision(events[0].revision);
  await readRevision(events[1].revision);
  await revision(record.revision);
  await document.assertCurrent();
  return { record, claim, line, receivedQuantity, revision, current: document.assertCurrent };
}

export type PurchaseSource = Awaited<ReturnType<typeof purchaseSource>>;
