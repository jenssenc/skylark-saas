/** ALC 在原租户和空间锁内校验已确认的合作关系。只给调用方准入结论，避免向仓库披露协议、账户或结算。 */
import { ConflictException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { AssetAcquisition } from "./asset-acquisitions";
import type { AssetExitRecord } from "./asset-exit";
import type { RentalAssetOperatingProfile } from "./asset-operating-profile";
import { decodePartner, invalidPartner, partnerGrantWindows, partnerNamespace, partnerReturnLocation,
  type AgreementRow, type PartnerScope, type PartnerTx } from "./postgres-partner-storage";

type Read = Pick<PartnerTx, "$queryRaw">;

/** 转为自购的单件没有第二条合作接收索引。与原签收、终止凭证同一空间内核对后继单件及其取得行。 */
function purchasedSuccessors(scope: PartnerScope) {
  return sql`SELECT item#>>'{target,id}' AS asset_id, item#>>'{basis,claims,0,claimId}' AS claim_id
    FROM rental_partner_events e CROSS JOIN LATERAL jsonb_array_elements(e.body#>'{input,ownershipChanges}') item
    WHERE e."tenantId"=${scope.tenantId} AND e."workspaceId"=${scope.workspaceId} AND e.action IN ('return','terminate')
      AND item#>>'{target,kind}'='asset' AND item#>>'{basis,type}'='purchase'`;
}

export async function retainPartnerLots(tx: Read, scope: PartnerScope, ids: string[]) {
  const linked = await tx.$queryRaw<{ receiptId: string }[]>(sql`SELECT "receiptId" FROM rental_partner_receipts
    WHERE "tenantId"=${scope.tenantId} AND "workspaceId"=${scope.workspaceId} AND kind='lot'
      AND "targetId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB))) LIMIT 1`);
  if (linked.length) throw new ConflictException("原经营批次已有合作接收，不能把出租与结算权限平移至拆并后的批次");
}

export async function retainPartnerProfile(tx: Read, before: RentalAssetOperatingProfile, after: RentalAssetOperatingProfile) {
  if (before.ownerKind === after.ownerKind && before.ownerName === after.ownerName && before.source === after.source
    && before.sourceReference === after.sourceReference && before.currency === after.currency
    && Date.parse(before.effectiveFrom) === Date.parse(after.effectiveFrom)) return;
  const linked = await tx.$queryRaw<{ id: string }[]>(sql`SELECT "receiptId" AS id FROM rental_partner_receipts
    WHERE "tenantId"=${before.tenantId} AND "workspaceId"=${before.workspaceId} AND kind='asset' AND "targetId"=${before.assetId}
    UNION ALL SELECT claim_id FROM (${purchasedSuccessors(before)}) p WHERE p.asset_id=${before.assetId} LIMIT 1`);
  if (linked.length) throw new ConflictException("合作接收与权属接续须保留原所有权、币种和来源，不能直接改写");
}

/** 原库存接收只索引一次。纠正无关备注或另一行不应被同单的合作关系阻断。 */
export async function retainPartnerClaims(tx: Read, before: AssetAcquisition, after: AssetAcquisition) {
  const changed = before.links.filter(link => {
    if (link.status !== "active" || !link.source.assetId) return false;
    const next = after.links.find(row => row.id === link.id);
    return !next || next.status !== "active" || next.lineId !== link.lineId || next.quantity !== link.quantity
      || before.fields.source !== after.fields.source || before.fields.sourceReference !== after.fields.sourceReference
      || before.fields.currency !== after.fields.currency || before.fields.supplierName !== after.fields.supplierName;
  });
  if (!changed.length) return;
  const refs = changed.map(link => ({ asset_id: link.source.assetId, claim_id: link.id }));
  const linked = await tx.$queryRaw<{ id: string }[]>(sql`WITH changed AS (
      SELECT * FROM jsonb_to_recordset(CAST(${JSON.stringify(refs)} AS JSONB)) AS c(asset_id text, claim_id text)
    ) SELECT r."receiptId" AS id FROM changed c JOIN rental_partner_receipts r ON r."targetId"=c.asset_id
    JOIN rental_partner_events e ON e."tenantId"=r."tenantId" AND e."workspaceId"=r."workspaceId" AND e.id=r."receiptId"
    WHERE r."tenantId"=${before.tenantId} AND r."workspaceId"=${before.workspaceId} AND r.kind='asset'
      AND (e.body#>'{input,claimIds}') ? c.claim_id
    UNION ALL SELECT claim_id FROM changed JOIN (${purchasedSuccessors(before)}) p USING (asset_id,claim_id) LIMIT 1`);
  if (linked.length) throw new ConflictException("原接收已用于合作经营，不能撤销或转移该来源份额");
}

/** 到期或召回仍可按原签收人交回，其他处置必须同时具备原批准、协议授权及有效期间。 */
export async function partnerExitPermitted(tx: Read, exit: AssetExitRecord, at: string) {
  const { tenantId, workspaceId, fields: { target, type, recipient } } = exit;
  const [row] = await tx.$queryRaw<Array<AgreementRow & { receiptId: string; verified: boolean }>>(sql`
    SELECT a.*,r."receiptId",i.id IS NOT NULL AS verified FROM rental_partner_receipts r
    JOIN rental_partner_agreements a ON a."tenantId"=r."tenantId" AND a."workspaceId"=r."workspaceId" AND a.id=r."agreementId"
    LEFT JOIN rental_partner_events e ON e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId"
      AND e."agreementId"=a.id AND e.revision=a.revision AND e.fingerprint=a.fingerprint
    LEFT JOIN rental_order_idempotency_records i ON i."tenantId"=e."tenantId" AND i."workspaceId"=e."workspaceId"
      AND i.action=${partnerNamespace} AND i."idempotencyKey"=e."operationKey" AND i.status='succeeded' AND i."orderId" IS NULL
      AND i."requestHash"=e."requestHash" AND i.response->>'eventId'=e.id
    WHERE r."tenantId"=${tenantId} AND r."workspaceId"=${workspaceId} AND r.kind=${target.kind} AND r."targetId"=${target.id}`);
  if (!row) return true;
  const agreement = decodePartner(exit, row);
  const receipt = agreement.receipts.find(item => item.id === row.receiptId);
  if (!row.verified || !receipt || receipt.target.id !== target.id || receipt.target.kind !== target.kind) throw invalidPartner();
  const { terms } = agreement;
  const time = Date.parse(at), approval = exit.approval && Date.parse(exit.approval.approvedAt);
  if (agreement.status !== "active" || !terms.exitTypes.includes(type) || terms.ownerName !== exit.source.ownerName
    || terms.itemGroupId !== exit.source.itemGroupId || exit.source.currency !== terms.currency
    || !exit.source.acquisitionSources.includes(terms.source) || time < Date.parse(receipt.receivedAt)
    || approval !== null && approval < Date.parse(receipt.recordedAt)) return false;
  const grant = (await partnerGrantWindows(tx, exit, [agreement])).get(receipt.id);
  if (type === "return_to_owner") {
    return recipient === terms.ownerName && partnerReturnLocation(terms, target.locationId)
      && (!exit.fields.targetLocationId || partnerReturnLocation(terms, exit.fields.targetLocationId));
  }
  // 仅交回所有人允许沿原合同收尾。过期补签后的独立期间要重新核批其他处置。
  return target.locationId === terms.locationId && !!grant && time >= grant.start
    && (approval === null || approval >= grant.start) && Math.max(time, Date.now()) < grant.end;
}
