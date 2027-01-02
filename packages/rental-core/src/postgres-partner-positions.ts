/** 合作实物只按原接收和实际交接列示。授权截止、验收、在途与在租分别核实，报价仍须另验指定租期。 */
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { ACQUISITION_READ_CODES } from "./asset-acquisitions";
import { ASSET_PROFILE_READ_CODES } from "./asset-operating-profile";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { LOT_READ_CODES } from "./operating-lots";
import type { PartnerAssetList, PartnerAssetPosition, PartnerAssetQuery, PartnerReceipt } from "./partner-assets";
import { partnerReceiptEvidence, type PartnerSources } from "./postgres-partner-receiving";
import { decodePartner, invalidPartner, partnerGrantEnd, partnerHistories, type AgreementRow, type PartnerActor,
  type PartnerRecord } from "./postgres-partner-storage";

/** a 为协议主档，原协议与实物清单均先收窄当前空间、经办人、接收及允许退回的全部地点。 */
export function partnerDirectoryScope(actor: PartnerActor,
  { operatorId, ownerName, itemGroupId }: Pick<PartnerAssetQuery, "operatorId" | "ownerName" | "itemGroupId">) {
  const { tenantId, workspaceId, own, userId, locations } = actor;
  return sql`a."tenantId"=${tenantId} AND a."workspaceId"=${workspaceId}
    ${own ? sql`AND a."createdBy"=${userId}` : sql``}
    ${locations ? sql`AND a."locationId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(locations)} AS JSONB)))
      AND a.body#>'{terms,returnLocationIds}' <@ CAST(${JSON.stringify(locations)} AS JSONB)` : sql``}
    ${operatorId ? sql`AND a."operatorId"=${operatorId}` : sql``}
    ${itemGroupId ? sql`AND a."itemGroupId"=${itemGroupId}` : sql``}
    ${ownerName ? sql`AND a.body->>'ownerName'=${ownerName}` : sql``}`;
}

type Index = { agreementId: string; receiptId: string };
type Receipt = { record: PartnerRecord; receipt: PartnerReceipt; terminatedAt: string | null; authorizedFrom: string | null };

async function receiptIndex(tx: RentalCoreFactTransaction, actor: PartnerActor, query: PartnerAssetQuery, after?: string) {
  const { own, locations, userId } = actor;
  const { agreementId, locationId } = query;
  const asset = ASSET_PROFILE_READ_CODES.some(actor.has) && (actor.has("rental-core:asset:view") || actor.has("rental-core:asset:manage"));
  const lot = LOT_READ_CODES.some(actor.has);
  if (!ACQUISITION_READ_CODES.some(actor.has) || !asset && !lot) throw new ForbiddenException("合作实物须有原取得和资产或批次读取权限");
  return tx.$queryRaw<Index[]>(sql`SELECT r."agreementId",r."receiptId" FROM rental_partner_receipts r
    JOIN rental_partner_agreements a ON a."tenantId"=r."tenantId" AND a."workspaceId"=r."workspaceId" AND a.id=r."agreementId"
    LEFT JOIN rental_assets s ON r.kind='asset' AND s."tenantId"=r."tenantId" AND s."workspaceId"=r."workspaceId" AND s.id=r."targetId"
    LEFT JOIN rental_operating_lots l ON r.kind='lot' AND l."tenantId"=r."tenantId" AND l."workspaceId"=r."workspaceId" AND l.id=r."targetId"
    WHERE ${partnerDirectoryScope(actor, query)}
      AND ((${asset} AND r.kind='asset') OR (${lot} AND r.kind='lot'))
      ${agreementId ? sql`AND a.id=${agreementId}` : sql``}
      ${after ? sql`AND r."receiptId">${after}` : sql``}
      ${locationId ? sql`AND COALESCE(s."locationId",l."locationId")=${locationId}` : sql``}
      ${locations ? sql`AND COALESCE(s."locationId",l."locationId") IN
        (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(locations)} AS JSONB)))` : sql``}
      ${own ? sql`AND (l."createdBy"=${userId} OR EXISTS (SELECT 1 FROM rental_work_orders w
        WHERE w."tenantId"=r."tenantId" AND w."workspaceId"=r."workspaceId" AND w."assetId"=s.id
          AND (w."createdBy"=${userId} OR w."assigneeId"=${userId})))` : sql``}
    ORDER BY r."receiptId" LIMIT 100`);
}

async function readReceipts(tx: RentalCoreFactTransaction, actor: PartnerActor, index: Index[], known: Map<string, Receipt>) {
  const ids = [...new Set(index.filter(row => !known.has(row.receiptId)).map(row => row.agreementId))];
  if (ids.length) {
    const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT * FROM rental_partner_agreements
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))`);
    if (rows.length !== ids.length) throw invalidPartner();
    const records = rows.map(row => decodePartner(actor, row));
    for (const record of records) actor.visible(record.terms, record.createdBy);
    const history = await partnerHistories(tx, actor, records);
    for (const record of records) {
      const { terminatedAt, authorizedFrom, accepted } = history.get(record.id)!;
      for (const receipt of record.receipts) {
        const acceptedAt = accepted.get(receipt.id);
        known.set(receipt.id, { receipt, record, terminatedAt, authorizedFrom: acceptedAt === undefined || !record.terms.rentalAuthorized
          ? null : new Date(Math.max(authorizedFrom, acceptedAt)).toISOString() });
      }
    }
  }
  return index.map(row => {
    const item = known.get(row.receiptId);
    if (!item || item.record.id !== row.agreementId) throw invalidPartner();
    return item;
  });
}

function positions(items: Receipt[], evidence: Awaited<ReturnType<typeof partnerReceiptEvidence>>) {
  const result = new Map<string, PartnerAssetPosition>();
  for (const { receipt, record, terminatedAt, authorizedFrom } of items) {
    const locationId = evidence.locations.get(receipt.id);
    if (!locationId) throw invalidPartner();
    const recall = Math.min(record.recalledAt ? Date.parse(record.recalledAt) : Infinity,
      receipt.recalledAt ? Date.parse(receipt.recalledAt) : Infinity);
    const end = Math.min(partnerGrantEnd(record.endAt, record.recalledAt, receipt.recalledAt),
      terminatedAt ? Date.parse(terminatedAt) : Infinity);
    result.set(receipt.id, { agreementId: record.id, agreementNo: record.agreementNo, revision: record.revision,
      ownerName: record.ownerName, operatorId: record.operatorId, partnerName: record.partnerName, itemGroupId: record.itemGroupId,
      receiptId: receipt.id, target: receipt.target, receivedAt: receipt.receivedAt, quantity: receipt.quantity,
      status: receipt.acceptedAt ? "held" : "inspection_pending", remainingQuantity: receipt.quantity, pendingReturnQuantity: 0,
      locationId, rentalAuthorized: record.terms.rentalAuthorized, recalledAt: Number.isFinite(recall) ? new Date(recall).toISOString() : null,
      authorizedFrom, expiresAt: new Date(end).toISOString(), conflicts: [] });
  }
  for (const exit of evidence.handovers) {
    const row = result.get(exit.receiptId)!;
    if (row.remainingQuantity - exit.quantity !== exit.remainingQuantity) throw invalidPartner();
    row.remainingQuantity = exit.remainingQuantity;
    if (exit.awaitingAcknowledgement) row.pendingReturnQuantity += exit.quantity;
    if (!row.remainingQuantity) row.locationId = null;
    if (row.pendingReturnQuantity) row.status = "return_pending";
    else if (!row.remainingQuantity) row.status = "exited";
  }
  for (const conflict of evidence.conflicts) {
    const row = result.get(conflict.receiptId)!;
    row.conflicts.push(conflict);
    if (conflict.code === "in_transit") { row.locationId = null; row.status = "in_transit"; }
    if (conflict.code === "in_use" && !conflict.poolOnly && row.status !== "in_transit") row.status = "in_use";
  }
  return result.values();
}

/** 接收索引只选候选，保管状态和授权截止须查回原交接才能过滤。游标永远指向上一页最后一条匹配的实物。 */
export async function partnerPositions<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  query: PartnerAssetQuery): Promise<PartnerAssetList> {
  if (query.locationId && !actor.covers([query.locationId])) throw new NotFoundException("保管地点不在当前范围");
  const now = new Date(), observedAt = now.toISOString(), rows: PartnerAssetPosition[] = [];
  const known = new Map<string, Receipt>();
  let after = query.after;
  for (;;) {
    const index = await receiptIndex(tx, actor, query, after);
    if (!index.length) break;
    const items = await readReceipts(tx, actor, index, known);
    const evidence = await partnerReceiptEvidence(tx, reads, actor, items, now);
    for (const row of positions(items, evidence)) {
      if (query.locationId && row.locationId !== query.locationId || query.status && query.status !== row.status
        || query.expiresBy && Date.parse(row.expiresAt) > Date.parse(query.expiresBy)) continue;
      if (rows.length === 50) return { rows, nextAfter: rows[49].receiptId, observedAt };
      rows.push(row);
    }
    if (index.length < 100) break;
    after = index[index.length - 1].receiptId;
  }
  return { rows, nextAfter: null, observedAt };
}
