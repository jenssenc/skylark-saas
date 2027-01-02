/** 退出与原取得行通过单件登记或批次根份额双向核对。只读已核权的原接收，不据标签或金额推算份额。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import type { AssetExitOrigin, AssetExitRecord, AssetExitView } from "./asset-exit";
import { AssetAcquisitionSchema } from "./asset-acquisitions";
import { exitInvalid } from "./asset-exit-policy";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import { exitRegistrationAt, type AssetExitSubject } from "./postgres-asset-exit-facts";
import type { RentalAssetExitRepository } from "./postgres-asset-exit";
import { checkCustody, purchaseHandovers } from "./postgres-purchase-handover";
import { purchaseSource } from "./postgres-purchase-return-source";
import { requestFingerprint } from "./postgres-idempotency";

export async function readExitClaim<Tx extends RentalCoreFactTransaction>(tx: Tx, acquisitions: RentalAssetAcquisitionRepository<Tx>,
  tenantId: string, workspaceId: string, claimId: string, observedAt: string) {
  const document = await acquisitions.receiptCostDocument(tx, tenantId, claimId, false);
  const { record, claim } = document;
  if (record.workspaceId !== workspaceId || record.tenantId !== tenantId || record.status !== "confirmed" || claim.id !== claimId)
    throw exitInvalid();
  const at = Date.parse(observedAt);
  if (Date.parse(claim.recordedAt) > at || claim.voidedAt && Date.parse(claim.voidedAt) <= at) return null;
  const revisions = await tx.$queryRaw<Array<{ revision: number }>>(sql`SELECT revision FROM rental_asset_acquisition_events
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "acquisitionId"=${record.id}
      AND body->>'action'='link' AND body#>>'{after,links,-1,id}'=${claimId} LIMIT 2`);
  if (revisions.length !== 1) throw exitInvalid();
  const { revision } = revisions[0];
  const { action, before, after, operationId, reason } = await document.revisionEvent(revision);
  const line = after.fields.lines.find(item => item.id === claim.lineId);
  const actorId = claim.recordedBy, id = record.id;
  const original = { ...claim, status: "active", voidedAt: null, voidedBy: null };
  if (!line || action !== "link" || !before || !AssetAcquisitionSchema.safeParse(before).success
    || before.tenantId !== tenantId || before.workspaceId !== workspaceId || before.id !== id || before.revision !== revision - 1
    || before.status !== "confirmed" || after.status !== "confirmed" || after.updatedBy !== actorId || after.updatedAt !== claim.recordedAt
    || before.confirmedAt !== record.confirmedAt || after.confirmedAt !== record.confirmedAt
    || before.confirmedBy !== record.confirmedBy || after.confirmedBy !== record.confirmedBy
    || !isDeepStrictEqual(before.fields, after.fields) || !isDeepStrictEqual(after.links, [...before.links, original])) throw exitInvalid();
  const input = { operationId, expectedRevision: revision - 1, confirmed: true, reason, lineId: line.id,
    sourceType: claim.source.type, sourceId: claim.source.id, quantity: claim.quantity };
  const result = { tenantId, workspaceId, actorId, id, receipt: { status: "committed", operationId, action, id, revision } };
  const receipts = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND action='asset_acquisition.link' AND status='succeeded'
      AND "orderId" IS NULL AND "idempotencyKey"=${requestFingerprint([workspaceId, actorId, operationId])}
      AND "requestHash"=${requestFingerprint({ tenantId, workspaceId, actorId, id, action, input })}
      AND response=CAST(${JSON.stringify(result)} AS JSONB)`);
  if (receipts.length !== 1) throw exitInvalid();
  await acquisitions.verifyCostReceipt(tx, after, claim, false);
  // 关联后可补单位、更正凭证或继续接收。旧时点只用当时已登记的原文，并按今天的权限重新核对该修订。
  let version = record.revision;
  if (Date.parse(record.updatedAt) > at) {
    const rows = await tx.$queryRaw<Array<{ revision: number }>>(sql`SELECT revision FROM rental_asset_acquisition_events
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "acquisitionId"=${id}
        AND revision>=${revision} AND (body#>>'{after,updatedAt}')::timestamptz<=${new Date(at)}
      ORDER BY revision DESC LIMIT 1`);
    if (!rows.length) throw exitInvalid();
    version = rows[0].revision;
  }
  const basis = version === revision ? after : (await document.revisionEvent(version)).after;
  const basisLine = basis.fields.lines.find(item => item.id === claim.lineId);
  if (!basisLine || basis.status !== "confirmed" || version < revision || version > record.revision
    || Date.parse(basis.updatedAt) > at || Date.parse(basis.updatedAt) < Date.parse(claim.recordedAt)
    || basis.confirmedAt !== record.confirmedAt || basis.confirmedBy !== record.confirmedBy
    || !isDeepStrictEqual(basis.links.find(link => link.id === claimId), original)
    || version === record.revision && !isDeepStrictEqual(basis, record)) throw exitInvalid();
  const receivedQuantity = basis.links.filter(link => link.lineId === line.id && link.status === "active")
    .reduce((total, link) => total + link.quantity, 0);
  await document.assertCurrent();
  return { claim, id, revision, line: basisLine, basis, receivedQuantity, assertRevisionVisible: document.assertRevisionVisible };
}

type Claim = NonNullable<Awaited<ReturnType<typeof readExitClaim>>>;
export function exitClaimFilter(origin: Claim) {
  const { claim } = origin;
  if (claim.source.type === "asset_onboarding") return sql`e.kind='asset' AND e."targetId"=${claim.source.assetId}`;
  return sql`e.kind='lot' AND EXISTS (SELECT 1 FROM rental_operating_lot_portions p
    JOIN rental_operating_lot_roots r ON r.id=p."rootId" AND r."tenantId"=p."tenantId" AND r."workspaceId"=p."workspaceId"
    WHERE p."tenantId"=e."tenantId" AND p."workspaceId"=e."workspaceId" AND p."lotId"=e."targetId"
      AND r."acquisitionId"=${origin.id} AND r."claimId"=${claim.id})`;
}

/** 仅详情核采购退回。复用采购办理的逐根限额及原收据，清单筛选只核来源，避免逐行重读其它交接。 */
async function readPurchaseShare<Tx extends RentalCoreFactTransaction>(tx: Tx, acquisitions: RentalAssetAcquisitionRepository<Tx>,
  exits: RentalAssetExitRepository<Tx>, record: AssetExitRecord, origin: Claim, locations: readonly string[] | undefined,
  observedAt: string, historical: boolean, unlinkedQuantity: number): Promise<AssetExitOrigin["purchase"]> {
  const { claim, basis, line } = origin;
  const { tenantId, workspaceId, fields, disposition } = record;
  if (!disposition || fields.type !== "retire" && fields.type !== "return_to_owner" || !fields.recipient
    || basis.fields.source !== "purchased" || basis.fields.supplierName !== fields.recipient
    || !line.unit || line.amount === null || !record.source.acquisitionSources.includes("purchased")) return null;
  const asOf = new Date(observedAt);
  if (historical) {
    // 当时的有效接收可在后来更正或撤销。原时点没有返还关联时，不应用后来凭证的供应方和状态重新判定。
    const prior = await tx.$queryRaw<Array<{ id: string }>>(sql`SELECT id FROM rental_asset_purchase_returns
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "claimId"=${claim.id} AND action='handover'
        AND "recordedAt"<=${asOf} LIMIT 1`);
    if (!prior.length) return { entries: [], returnedQuantity: 0, remainingQuantity: claim.quantity,
      linkedQuantity: 0, availableQuantity: null, options: null };
  }
  if (claim.status !== "active") throw exitInvalid();
  const source = await purchaseSource(tx, acquisitions, tenantId, claim.id, false);
  if (source.record.id !== basis.id || source.line.id !== line.id || source.record.workspaceId !== record.workspaceId
    || !historical && (source.record.revision !== basis.revision || source.receivedQuantity !== origin.receivedQuantity)) throw exitInvalid();
  const { handovers, returnedQuantity } = await purchaseHandovers(tx, source, exits, locations, false, historical ? { asOf } : undefined);
  await source.current();
  const entries = handovers.entries.map(row => {
    const { id, revision, acquisitionRevision, operationId, recordedAt, quantity, handover } = row;
    const { exitId, exitRevision, targetId, rootId, physicalId, handedOverAt, recipient, locationId, targetLocationId } = handover;
    if (Date.parse(recordedAt) > asOf.getTime() || acquisitionRevision > basis.revision || exitId === record.id && (physicalId !== disposition.sourceId
      || exitRevision !== disposition.revision || targetId !== fields.target.id || handedOverAt !== disposition.handedOverAt
      || locationId !== fields.target.locationId || targetLocationId !== fields.targetLocationId || recipient !== fields.recipient)) throw exitInvalid();
    return { id, revision, acquisitionRevision, operationId, recordedAt, quantity, exitId, exitRevision, targetId, rootId,
      physicalId, handedOverAt, recipient, locationId, targetLocationId };
  });
  const returned = entries.reduce((total, row) => total + row.quantity, 0);
  const linkedQuantity = entries.reduce((total, row) => row.exitId === record.id ? total + row.quantity : total, 0);
  if (returned !== returnedQuantity || returned > claim.quantity || linkedQuantity + unlinkedQuantity > disposition.quantity)
    throw exitInvalid();
  const options = historical ? null : handovers.options.filter(row => row.exitId === record.id)
    .map(({ rootId, availableQuantity }) => ({ rootId, availableQuantity }));
  const remainingQuantity = claim.quantity - returned;
  const availableQuantity = options && Math.min(unlinkedQuantity, remainingQuantity,
    options.reduce((total, option) => total + option.availableQuantity, 0));
  return { entries, returnedQuantity: returned, remainingQuantity, linkedQuantity, availableQuantity, options };
}

/** 根份额和接收份额共用同一张交接。不暴露其它来源的编号或数量，原表占用只用于限制候选及核对完整性。 */
async function handoverBalance(tx: RentalCoreFactTransaction, record: AssetExitRecord, observedAt: string) {
  const { disposition, tenantId, workspaceId, id } = record;
  if (!disposition) return 0;
  const rows = await tx.$queryRaw<Array<{ taken: bigint }>>(sql`SELECT COALESCE(SUM(quantity),0) AS taken
    FROM rental_asset_purchase_returns WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId}
      AND "exitId"=${id} AND action='handover' AND "recordedAt"<=${new Date(observedAt)}`);
  const left = disposition.quantity - Number(rows[0]?.taken);
  if (!Number.isSafeInteger(left) || left < 0 || left > disposition.quantity) throw exitInvalid();
  return left;
}

export function exitPurchaseHandover(record: AssetExitRecord, origins: AssetExitOrigin[] | null, historical: boolean): AssetExitView["purchaseHandover"] {
  if (!record.disposition || !origins?.some(row => row.purchase)
    || origins.reduce((total, row) => total + row.quantityInTarget, 0) !== record.source.quantity) return null;
  const linkedQuantity = origins.reduce((total, row) => total + (row.purchase?.linkedQuantity ?? 0), 0);
  const unlinkedQuantity = record.disposition.quantity - linkedQuantity;
  const capacity = origins.reduce((total, row) => total + (row.purchase?.availableQuantity ?? 0), 0);
  return { linkedQuantity, unlinkedQuantity, availableQuantity: historical ? null : Math.min(unlinkedQuantity, capacity) };
}

export async function exitOrigins<Tx extends RentalCoreFactTransaction>(tx: Tx, acquisitions: RentalAssetAcquisitionRepository<Tx>,
  record: AssetExitRecord, subject: AssetExitSubject, observedAt: string, locations: readonly string[] | undefined, required?: Claim,
  detail?: { exits: RentalAssetExitRepository<Tx>; historical: boolean; canReadTransfers: boolean }) {
  const { tenantId, workspaceId, fields: { target }, disposition } = record;
  const origins: AssetExitOrigin[] = [];
  const portions = subject.portions ?? [];
  const claimIds = new Set(portions.map(part => part.source.claimId));
  const purchaseExit = detail && disposition && record.source.acquisitionSources.includes("purchased")
    && (record.fields.type === "retire" || record.fields.type === "return_to_owner") && record.fields.recipient;
  const unlinkedQuantity = purchaseExit ? await handoverBalance(tx, record, observedAt) : null;
  if (target.kind === "asset" && subject.registrationId) {
    const { claimId } = await exitRegistrationAt(tx, record, target.id, subject.registrationId, new Date(observedAt));
    if (claimId) claimIds.add(claimId);
  }
  if (required && !claimIds.has(required.claim.id)) throw new NotFoundException("退出单未关联该接收份额");
  for (const claimId of required ? [required.claim.id] : claimIds) {
    try {
      const origin = required ?? await readExitClaim(tx, acquisitions, tenantId, workspaceId, claimId, observedAt);
      if (!origin) throw exitInvalid();
      const { claim, line, id, revision, basis, receivedQuantity } = origin;
      let quantity = 0;
      let transfers: AssetExitOrigin["transfers"] = null;
      if (target.kind === "asset") {
        if (claim.source.assetId !== target.id || claim.source.id !== subject.registrationId || claim.quantity !== 1
          || origins.length) throw exitInvalid();
        if (disposition) {
          const custody = await checkCustody(tx, origin, record, locations);
          if (detail?.canReadTransfers) transfers = custody;
        }
        quantity = 1;
      } else {
        for (const portion of portions.filter(part => part.source.claimId === claim.id)) {
          const source = portion.source;
          if (source.acquisitionId !== id || source.lineId !== line.id || source.receiptId !== claim.source.id
            || source.receiptOperationId !== claim.source.operationId || source.receiptRecordedAt !== claim.source.recordedAt
            || source.claimQuantity !== claim.quantity || source.receivedQuantity !== claim.source.quantity
            || source.locationId !== line.locationId || source.itemGroupId !== line.itemGroupId || revision > source.acquisitionRevision
            || source.acquisitionRevision > basis.revision || source.unit !== line.unit || source.currency !== basis.fields.currency
            || source.source !== basis.fields.source)
            throw exitInvalid();
          await origin.assertRevisionVisible(source.acquisitionRevision);
          quantity += portion.quantity;
        }
      }
      if (!quantity || quantity > claim.quantity || record.source.itemGroupId !== line.itemGroupId) throw exitInvalid();
      // 部分合批没有逐根出库依据。只能显示来源构成，绝不能把整笔处置款或交接量复制给每个来源。
      const attributable = disposition && Date.parse(claim.recordedAt) <= Date.parse(disposition.handedOverAt);
      const purchase = detail && unlinkedQuantity !== null ? await readPurchaseShare(tx, acquisitions, detail.exits,
        record, origin, locations, observedAt, detail.historical, unlinkedQuantity) : null;
      if (purchase && purchase.linkedQuantity > quantity) throw exitInvalid();
      let disposedQuantity: number | null = null;
      if (unlinkedQuantity === 0 && purchase) disposedQuantity = purchase.linkedQuantity;
      else if (purchase?.linkedQuantity === quantity) disposedQuantity = quantity;
      else if (attributable && quantity === record.source.quantity) disposedQuantity = disposition.quantity;
      else if (attributable && disposition.quantity === record.source.quantity) disposedQuantity = quantity;
      origins.push({ acquisitionId: id, acquisitionRevision: revision, lineId: line.id, claimId,
        documentRevision: basis.revision, supplierName: basis.fields.supplierName, sourceReference: basis.fields.sourceReference,
        lineQuantity: line.quantity, receivedQuantity, claimQuantity: claim.quantity, unit: line.unit ?? null, purchase,
        receiptType: claim.source.type, receiptId: claim.source.id, locationId: line.locationId,
        receiptRecordedAt: claim.source.recordedAt, receiptOperationId: claim.source.operationId, transfers,
        linkedAt: claim.recordedAt, quantityInTarget: quantity, disposedQuantity });
    } catch (error) {
      if (!required && (error instanceof ForbiddenException || error instanceof NotFoundException)) return null;
      throw error;
    }
  }
  if (unlinkedQuantity !== null && disposition && (!required || claimIds.size === 1)) {
    const linked = origins.reduce((total, row) => total + (row.purchase?.linkedQuantity ?? 0), 0);
    if (linked + unlinkedQuantity !== disposition.quantity) throw exitInvalid();
  }
  return origins;
}
