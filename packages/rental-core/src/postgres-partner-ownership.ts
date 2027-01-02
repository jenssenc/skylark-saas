/** 权属接续沿原退回签收和新取得或新协议。只登记双方已核的关系，不创建实物或结算。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PartnerAgreement, PartnerCommand, PartnerOwnershipChange, PartnerReceipt } from "./partner-assets";
import { assertPartnerAssetContinuation, canReenter } from "./postgres-asset-reentry";
import type { AssetExitSubject } from "./postgres-asset-exit-facts";
import { partnerReceiptReferences, verifyReceiptProfile, type PartnerEvidence, type PartnerSources } from "./postgres-partner-receiving";
import { invalidPartner, partnerConflict, partnerHistory, readPartner, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

type Timeline = Awaited<ReturnType<typeof partnerHistory>>["timeline"];
type Changes = NonNullable<PartnerAgreement["ownershipChanges"]>;

export function ownershipChanges(input: PartnerCommand) {
  return input.action === "return" || input.action === "terminate" ? input.ownershipChanges ?? [] : [];
}

/** 新件可改编号、调拨或再次交回。核再登记当时的入库原件，按后继实物的现行范围返回稳定引用。 */
export async function visiblePartnerReentries(tx: RentalCoreFactTransaction, actor: PartnerActor,
  record: PartnerRecord, timeline: Timeline) {
  const visible = new Map<string, string>();
  if (!canReenter(actor)) return visible;
  const requests = new Map(timeline.flatMap(({ input }) => input.action === "reenter" ? [[input.returnExitId, input] as const] : []));
  if (!requests.size) return visible;
  const receipts = new Map(record.receipts.map(row => [row.id, row.target]));
  const rows = await tx.$queryRaw<Array<{ exitId: string; originalId: string; successorId: string; serialNo: string;
    assetNo: string; locationId: string; accessible: boolean }>>(sql`SELECT r."exitId", r."originalId", r."successorId", r."serialNo",
      h."assetNo", a."locationId", ${actor.own ? sql`EXISTS (SELECT 1 FROM rental_work_orders w
        WHERE w."tenantId"=a."tenantId" AND w."workspaceId"=a."workspaceId" AND w."assetId"=a.id
          AND (w."createdBy"=${actor.userId} OR w."assigneeId"=${actor.userId}))` : sql`TRUE`} AS accessible
    FROM rental_asset_reentries r JOIN rental_assets a ON a."tenantId"=r."tenantId" AND a."workspaceId"=r."workspaceId"
      AND a.id=r."successorId"
    JOIN rental_asset_status_history h ON h."tenantId"=a."tenantId" AND h."workspaceId"=a."workspaceId" AND h."assetId"=a.id
      AND h.source='onboarding' AND h."sourceId"=r."exitId" AND h."fromStatus" IS NULL AND h."toStatus"='disabled'
    WHERE r."tenantId"=${actor.tenantId} AND r."workspaceId"=${actor.workspaceId}
      AND r."exitId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...requests.keys()])} AS jsonb)))`);
  actor.current();
  for (const row of rows) {
    const input = requests.get(row.exitId);
    if (!input || receipts.get(input.receiptId)?.id !== row.originalId || input.serialNo !== row.serialNo || input.assetNo !== row.assetNo)
      throw invalidPartner();
    requests.delete(row.exitId);
    if (row.accessible && actor.covers([row.locationId])) visible.set(row.exitId, row.successorId);
  }
  if (requests.size) throw invalidPartner();
  return visible;
}

/** 同一空间写锁内检查原交接和后继身份。已经承接整批的父批不能再把子批挂接给另一笔退回。 */
async function ensureUnused(tx: RentalCoreFactTransaction, actor: PartnerActor, changes: PartnerOwnershipChange[],
  receiptIds: Set<string>) {
  const { tenantId, workspaceId } = actor;
  // 替换占用整份原接收，接续只占一笔签退。两批部分签退仍可各自接续。
  const requested = changes.map(({ exitId, target }) => ({ exitId, kind: target.kind, id: target.id }));
  const prior = await tx.$queryRaw<{ id: string }[]>(sql`WITH RECURSIVE requested AS (
      SELECT "exitId" AS exit_id,kind,id FROM jsonb_to_recordset(CAST(${JSON.stringify(requested)} AS jsonb))
        AS item("exitId" text, kind text, id text)
    ), targets AS (
      SELECT kind,id FROM requested
      UNION
      SELECT 'lot', parent.id FROM targets t JOIN rental_operating_lots l ON t.kind='lot' AND l.id=t.id
        AND l."tenantId"=${tenantId} AND l."workspaceId"=${workspaceId}
        CROSS JOIN LATERAL jsonb_array_elements_text(l.body->'parentIds') parent(id)
    )
    SELECT e.id FROM rental_partner_events e WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId}
      AND e.action='receive' AND e.body#>>'{input,replacesReceiptId}' IN
        (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...receiptIds])} AS jsonb)))
    UNION ALL SELECT e.id FROM rental_partner_events e
      CROSS JOIN LATERAL jsonb_array_elements(e.body#>'{input,ownershipChanges}') item
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.action IN ('return','terminate')
      AND (item->>'exitId' IN (SELECT exit_id FROM requested)
        OR (item#>>'{target,kind}', item#>>'{target,id}') IN (SELECT kind,id FROM targets)) LIMIT 1`);
  if (prior.length) throw new ConflictException("原交回或后继实物已办理替换或权属接续");
}

async function successorReceipt(tx: RentalCoreFactTransaction, actor: PartnerActor, record: PartnerRecord,
  change: PartnerOwnershipChange, currentSource?: AssetExitSubject["source"]) {
  const { basis, target } = change;
  if (basis.type === "purchase") return { acquisition: "purchased" as const, claims: basis.claims,
    ownerName: null, suppliers: [record.ownerName, record.partnerName] };
  const next = await readPartner(tx, actor, basis.agreementId, false);
  if (!next) throw new NotFoundException("后继协议不在当前范围");
  const history = await partnerHistory(tx, actor, next);
  const receipt = next.receipts.find(item => item.id === basis.receiptId);
  const revision = history.timeline[basis.agreementRevision - 1];
  // 签收入库和复检可能在同一毫秒登记，必须按修订确定引用时已经验收。
  const accepted = history.timeline.find(({ eventId, input }) => input.action === "receive"
    ? eventId === basis.receiptId && input.condition === "accepted"
    : input.action === "inspect" && input.receiptId === basis.receiptId);
  if (next.id === record.id || !receipt || !revision || next.itemGroupId !== record.itemGroupId
    || next.operatorId === record.operatorId && next.ownerName === record.ownerName
    || receipt.target.id !== target.id || receipt.target.kind !== target.kind || receipt.target.revision > target.revision
    || target.kind === "lot" && receipt.target.revision !== target.revision
    || receipt.quantity !== change.quantity || Date.parse(receipt.receivedAt) < Date.parse(change.effectiveAt)
    || !receipt.acceptedAt || !accepted || accepted.revision > revision.revision
    || currentSource && (receipt.replacesReceiptId || next.revision !== basis.agreementRevision || next.status !== "active")) throw partnerConflict();
  // 办理时后继档案已按本次提交的修订锁定。回读时沿接续原件，不拿后续修订倒推当时的档案。
  if (currentSource && receipt.target.revision !== target.revision)
    await verifyReceiptProfile(tx, actor, receipt, currentSource);
  return { acquisition: next.terms.source, claims: receipt.receiptReferences, ownerName: next.ownerName, suppliers: [next.partnerName] };
}

function sameClaims(successor: Awaited<ReturnType<typeof successorReceipt>>, verified: PartnerReceipt["receiptReferences"]) {
  if (successor.acquisition === "purchased") {
    const claimed = new Map(successor.claims.map(ref => [ref.claimId, ref.revision]));
    return verified.every(row => claimed.get(row.claimId) === row.revision);
  }
  // 后继协议已冻结原接收。此后同一凭证的其他行可继续到货，须核原行、原份额及其历史修订。
  const received = new Map(successor.claims.map(ref => [ref.claimId, ref]));
  return verified.every(row => {
    const ref = received.get(row.claimId);
    return ref && ref.acquisitionId === row.acquisitionId && ref.lineId === row.lineId && ref.receiptId === row.receiptId
      && ref.quantity === row.quantity && ref.revision <= row.revision;
  });
}

export async function verifyNewPartnerOwnership<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, record: PartnerRecord, input: PartnerCommand, evidence: PartnerEvidence, now: Date) {
  const changes = ownershipChanges(input);
  if (!changes.length) return;
  if (!actor.canManage) throw new ForbiddenException("权属接续需要合作协议管理权限");
  const exits = new Map(evidence.handovers.map(exit => [exit.exitId, exit]));
  const changed = new Set(evidence.conflicts.filter(row => row.code === "source_changed").map(row => row.receiptId));
  const receiptIds = new Set<string>();
  for (const change of changes) {
    const exit = exits.get(change.exitId), { target, basis, quantity, effectiveAt } = change;
    const signedHere = input.action === "return" && input.exitId === change.exitId;
    if (!exit || exit.type !== "return_to_owner" || exit.awaitingAcknowledgement && !signedHere
      || exit.exitRevision !== change.exitRevision || exit.quantity !== quantity
      || Date.parse(effectiveAt) < Date.parse(exit.handedOverAt) || Date.parse(effectiveAt) > now.getTime())
      throw new ConflictException("权属接续须对应已核签收的原交接、数量及生效时点");
    const original = record.receipts.find(row => row.id === exit.receiptId);
    if (!original || changed.has(original.id) || original.target.kind !== target.kind || original.target.id === target.id)
      throw partnerConflict();
    receiptIds.add(original.id);
    const subject = target.kind === "asset" ? await reads.profiles.exitSource(tx, actor.tenantId, target.id, true)
      : await reads.lots.exitSource(tx, actor.tenantId, target.id, true);
    const { source } = subject;
    if (!subject.ownershipKnown || subject.ended || source.exitedQuantity || source.quantity !== quantity
      || source.target.revision !== target.revision || source.itemGroupId !== record.itemGroupId
      || target.kind === "lot" && evidence.units.get(original.id) !== source.unit
      || Date.parse(source.effectiveFrom) < Date.parse(exit.handedOverAt) || Date.parse(source.effectiveFrom) > now.getTime())
      throw partnerConflict();
    const successor = await successorReceipt(tx, actor, record, change, source);
    const { acquisition, claims, ownerName, suppliers } = successor;
    if (source.acquisitionSources.length !== 1 || source.acquisitionSources[0] !== acquisition || source.ownerName !== ownerName
      || source.ownerKind !== (basis.type === "purchase" ? "tenant" : "external")) throw partnerConflict();
    const verified = await partnerReceiptReferences(tx, reads, actor, subject, acquisition, suppliers,
      claims.map(row => row.claimId), effectiveAt, now);
    if (!sameClaims(successor, verified)) throw new ConflictException("后继取得凭证修订已变化");
    if (basis.type === "transfer") await reads.acquisitions.receiptCostDocuments(tx, actor.tenantId, claims);
    // 两端实物、取得凭证和后继协议均已核权。同型号和同数量无法证明有序列号的原件身份。
    if (target.kind === "asset") {
      actor.current();
      await assertPartnerAssetContinuation(tx, actor, original.target.id, target.id, exit.exitId);
    }
  }
  await ensureUnused(tx, actor, changes, receiptIds);
  actor.current();
}

/** 旧履约与结算仍归原协议。后继资料独立核权，不能借原签收回执穿透另一份协议。 */
export async function visiblePartnerOwnership<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, record: PartnerRecord, timeline: Timeline): Promise<Changes | null> {
  if (!actor.canManage) return null;
  const changes = timeline.flatMap(({ input, revision, recordedAt }) => ownershipChanges(input).map(change =>
    ({ ...change, revision, recordedAt })));
  if (!changes.length) return changes;
  const returns = new Map(record.receipts.flatMap(receipt => receipt.returns.map(row => [row.exitId, row] as const)));
  try {
    for (let i = 0; i < changes.length; i += 100) {
      const group = changes.slice(i, i + 100);
      const assets: string[] = [], lots: string[] = [];
      const claims: Array<{ claimId: string; revision: number }> = [];
      for (const change of group) {
        const item = returns.get(change.exitId);
        if (!item || item.exitRevision !== change.exitRevision || item.quantity !== change.quantity
          || Date.parse(item.handedOverAt) > Date.parse(change.effectiveAt) || Date.parse(change.effectiveAt) > Date.parse(change.recordedAt))
          throw invalidPartner();
        returns.delete(change.exitId);
        (change.target.kind === "asset" ? assets : lots).push(change.target.id);
        const successor = await successorReceipt(tx, actor, record, change);
        claims.push(...successor.claims);
      }
      if (assets.length) await reads.profiles.accountingSources(tx, actor.tenantId, assets);
      if (lots.length) await reads.lots.timeSources(tx, actor.tenantId, lots);
      const docs = await reads.acquisitions.receiptCostDocuments(tx, actor.tenantId, claims);
      await reads.acquisitions.verifyCostReceipts(tx, actor.tenantId, [...docs.values()].map(row => row.claim));
    }
  } catch (error) {
    if (error instanceof ForbiddenException || error instanceof NotFoundException) return null;
    throw error;
  }
  actor.current();
  return changes;
}
