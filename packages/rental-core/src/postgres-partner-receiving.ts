/** PART 只确认协议与已核接收/退出原件的关系。部分到货按实际登记件或经营批次逐笔挂接。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { join, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalAssetAcquisitionRepository } from "./postgres-asset-acquisitions";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import type { RentalAssetOperatingProfileRepository } from "./postgres-asset-operating-profile";
import { readExitClaim } from "./postgres-asset-exit-origins";
import { AssetOperatingProfileEventSchema } from "./asset-operating-profile";
import { ASSET_EXIT_READ_CODES } from "./asset-exit";
import { readPhysicalExitHandovers } from "./postgres-asset-exit-storage";
import { exitHandoverTotals, type AssetExitSubject } from "./postgres-asset-exit-facts";
import { assetReentryFacts } from "./postgres-asset-reentry";
import { readAssetTransfers } from "./postgres-asset-transfer-read";
import { readAssetControls } from "./postgres-asset-control-read";
import { peakReservedQuantity } from "./occupancy";
import { ACTIVE_ASSIGNMENTS } from "./allocation-policy";
import { readOrderReservations } from "./postgres-inventory-reservations";
import { partnerPoolKey, type PartnerPool } from "./postgres-partner-supply";
import type { PartnerAgreement, PartnerHandover, PartnerInput, PartnerReceipt, PartnerTerms } from "./partner-assets";
import { decodePartner, invalidPartner, partnerConflict, partnerGrantEnd, partnerHistories, partnerReturnLocation,
  type AgreementRow, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";

export interface PartnerSources<Tx extends RentalCoreFactTransaction> {
  acquisitions: RentalAssetAcquisitionRepository<Tx>;
  lots: RentalOperatingLotRepository<Tx>;
  profiles: RentalAssetOperatingProfileRepository<Tx>;
}
export async function partnerIdentity(tx: RentalCoreFactTransaction, actor: PartnerActor, terms: PartnerTerms) {
  actor.visible(terms, actor.userId);
  if (!actor.has("rental-os:station:view") || !actor.has("rental-core:catalog:view") && !actor.has("rental-core:catalog:manage"))
    throw new ForbiddenException("合作协议需要原履约主体、地点与型号读取权限");
  const { tenantId, workspaceId } = actor;
  const [operator] = await tx.$queryRaw<{ name: string }[]>(sql`SELECT o.name FROM rental_fulfillment_operators o
    JOIN rental_item_groups g ON g."tenantId"=o."tenantId" AND g."workspaceId"=o."workspaceId"
      AND g.id=${terms.itemGroupId} AND g.status='enabled' AND g."inventoryMode" IN ('serialized','quantity')
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId} AND o.id=${terms.operatorId}
      AND o.type='partner' AND o.status='enabled' FOR SHARE OF o,g`);
  const places = new Set([terms.locationId, ...terms.returnLocationIds]);
  const locations = await tx.rentalFulfillmentLocation.findMany({ where: { tenantId, workspaceId, status: "enabled",
    id: { in: [...places] } }, select: { id: true } });
  if (!operator?.name || locations.length !== places.size) throw new ConflictException("原合作主体、经营地点或实物型号不可用");
  return operator.name;
}

export function partnerReceipt(record: PartnerRecord, receiptId: string) {
  const receipt = record.receipts.find(row => row.id === receiptId);
  if (!receipt) throw new NotFoundException("协议内未找到原接收");
  return receipt;
}
export function releasedQuantity(handovers: readonly PartnerHandover[]) {
  return handovers.reduce((total, row) => total + (row.awaitingAcknowledgement ? 0 : row.quantity), 0);
}

/** 后补到货要覆盖从实际接收到登记时的每个时段。未核签的交回仍占协议额度。 */
function receiptPeak(record: PartnerRecord, handovers: readonly PartnerHandover[], since: string, now: Date) {
  const until = new Date(now.getTime() + 1).toISOString();
  const held = new Map(record.receipts.map(({ id, receivedAt, quantity }) => [id, { receivedAt, quantity }]));
  const periods: Array<{ startAt: string; endAt: string; quantity: number }> = [];
  for (const row of handovers) {
    if (row.awaitingAcknowledgement) continue;
    const receipt = held.get(row.receiptId);
    if (!receipt || row.quantity > receipt.quantity) throw invalidPartner();
    periods.push({ startAt: receipt.receivedAt, endAt: row.handedOverAt, quantity: row.quantity });
    receipt.quantity -= row.quantity;
  }
  for (const receipt of held.values()) {
    if (receipt.quantity) periods.push({ startAt: receipt.receivedAt, endAt: until, quantity: receipt.quantity });
  }
  return peakReservedQuantity(periods, since, until);
}

type ReceiptSource = { record: PartnerRecord; receipt: PartnerReceipt };

/** 已交回但尚未核签的数量同样已从库存扣除，不再出租；释放协议接收额度还须合作方签收。 */
async function partnerHandovers(tx: RentalCoreFactTransaction, actor: PartnerActor, items: ReceiptSource[]) {
  const handovers: PartnerHandover[] = [];
  const { tenantId, workspaceId, own, locations, userId } = actor;
  for (const kind of ["asset", "lot"] as const) {
    const receipts = items.filter(row => row.receipt.target.kind === kind);
    if (!receipts.length) continue;
    const ids = receipts.map(row => row.receipt.target.id);
    if (!ASSET_EXIT_READ_CODES.some(actor.has)) {
      const totals = await exitHandoverTotals(tx, tenantId, workspaceId, kind, ids);
      if (totals.size || receipts.some(row => row.receipt.returns.length)) throw new ForbiddenException("合作交接需要原退出单读取权限");
      continue;
    }
    const exits = await readPhysicalExitHandovers(tx, { tenantId, workspaceId, actor: userId, own, locations }, kind, ids);
    for (const { receipt, record } of receipts) {
      const linked = new Map(receipt.returns.map(row => [row.exitId, row]));
      if (linked.size !== receipt.returns.length) throw invalidPartner();
      for (const exit of exits.get(receipt.target.id)!) {
        const original = linked.get(exit.exitId);
        const locationId = exit.targetLocationId ?? exit.locationId;
        const crossStoreReturn = exit.type === "return_to_owner" && record.terms.returnLocationIds.includes(exit.locationId);
        if (exit.ownerName !== record.ownerName || exit.locationId !== record.locationId && !crossStoreReturn || exit.originalQuantity !== receipt.quantity
          || !record.terms.exitTypes.includes(exit.type) || Date.parse(exit.handedOverAt) < Date.parse(receipt.receivedAt)
          || exit.type === "return_to_owner" && exit.recipient !== record.ownerName
          || original && (exit.type !== "return_to_owner" || original.exitRevision !== exit.revision || original.quantity !== exit.quantity
            // 存量签收写的是原库存地点。两端必须来自同一已核退出单，保留旧签收原文。
            || original.handedOverAt !== exit.handedOverAt || original.locationId !== exit.locationId && original.locationId !== locationId))
          throw invalidPartner();
        linked.delete(exit.exitId);
        handovers.push({ receiptId: receipt.id, exitId: exit.exitId, exitRevision: exit.revision, type: exit.type,
          quantity: exit.quantity, remainingQuantity: exit.remainingQuantity, handedOverAt: exit.handedOverAt,
          recordedAt: exit.recordedAt, sourceLocationId: exit.locationId, locationId,
          awaitingAcknowledgement: exit.type === "return_to_owner" && !original });
      }
      if (linked.size) throw invalidPartner();
    }
  }
  return handovers;
}

/** 复检和权属接续允许补录档案备注。回查接收时的档案原版，不能把新权属套到原接收上。 */
export async function verifyReceiptProfile(tx: RentalCoreFactTransaction, actor: PartnerActor, receipt: PartnerReceipt,
  source: AssetExitSubject["source"]) {
  const { target } = receipt;
  if (target.kind !== "asset" || source.target.kind !== target.kind || source.target.id !== target.id
    || source.target.revision <= target.revision) throw partnerConflict();
  const [row] = await tx.$queryRaw<{ body: unknown }[]>(sql`SELECT body FROM rental_asset_operating_profile_events
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId} AND "assetId"=${target.id} AND revision=${target.revision}`);
  const parsed = AssetOperatingProfileEventSchema.safeParse(row?.body);
  if (!parsed.success) throw invalidPartner();
  const { after } = parsed.data;
  if (after.tenantId !== actor.tenantId || after.workspaceId !== actor.workspaceId || after.assetId !== target.id
    || after.revision !== target.revision || !(Date.parse(after.recordedAt) <= Date.parse(receipt.recordedAt))) throw invalidPartner();
  if (after.source !== source.acquisitionSources[0] || after.sourceReference !== source.sourceReference
    || after.ownerKind !== source.ownerKind || after.ownerName !== source.ownerName || after.currency !== source.currency
    || Date.parse(after.effectiveFrom) !== Date.parse(source.effectiveFrom)) throw partnerConflict();
}

async function receiveSource<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord, item: PartnerInput<"receive"> | PartnerReceipt, now: Date) {
  const { tenantId } = actor;
  const { target, quantity, receivedAt } = item;
  const subject = target.kind === "asset" ? await reads.profiles.exitSource(tx, tenantId, target.id, true)
    : await reads.lots.exitSource(tx, tenantId, target.id, true);
  const { source } = subject;
  // 首次接收须整件或整批。复验前若已部分签退，只能核验扣除同笔原交接后的剩余实物。
  const signed = "returns" in item ? item.returns.reduce((sum, row) => sum + row.quantity, 0) : 0;
  if (!subject.ownershipKnown || subject.ended || source.exitedQuantity !== signed || source.quantity !== quantity || source.ownerKind !== "external"
    || source.ownerName !== record.ownerName || source.target.locationId !== record.locationId
    || source.currency !== record.terms.currency || source.itemGroupId !== record.itemGroupId || source.acquisitionSources.length !== 1
    || source.acquisitionSources[0] !== record.terms.source || Date.parse(receivedAt) > now.getTime()
    || Date.parse(receivedAt) >= Date.parse(record.endAt) || Date.parse(source.effectiveFrom) > now.getTime()) throw partnerConflict();
  if (source.target.revision !== target.revision) {
    if (!("receiptReferences" in item)) throw partnerConflict();
    await verifyReceiptProfile(tx, actor, item, source);
  }
  const claimIds = "claimIds" in item ? item.claimIds : item.receiptReferences.map(row => row.claimId);
  const references = await partnerReceiptReferences(tx, reads, actor, subject, record.terms.source, [record.partnerName], claimIds, receivedAt, now);
  // 一张取得凭证只有一个供货主体。同名不能证明同一身份，分批到货和拆分后的份额沿首次核定的主体办理。
  // 读写均在原空间锁内，跨协议只判断冲突，不返回另一份协议的资料。
  const documents = [...new Set(references.map(ref => ref.acquisitionId))];
  const conflicts = await tx.$queryRaw<{ id: string }[]>(sql`SELECT c.id FROM rental_partner_events e
    JOIN rental_partner_agreements a ON a."tenantId"=e."tenantId" AND a."workspaceId"=e."workspaceId" AND a.id=e."agreementId"
    CROSS JOIN LATERAL jsonb_array_elements_text(e.body#>'{input,claimIds}') ref(id)
    JOIN rental_asset_acquisition_claims c ON c."tenantId"=e."tenantId" AND c."workspaceId"=e."workspaceId" AND c.id=ref.id
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${actor.workspaceId} AND e.action='receive'
      AND a."operatorId"<>${record.operatorId}
      AND c."acquisitionId" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(documents)} AS JSONB))) LIMIT 1`);
  if (conflicts.length) throw new ConflictException("原取得凭证已核定其他合作主体，请核对原接收");
  return { receiptReferences: references, unit: source.unit };
}

/** 新合作与转为自购都从原取得行核对实收。后继来源可以有自己的地点、币种与凭证。 */
export async function partnerReceiptReferences<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  subject: AssetExitSubject, acquisitionSource: PartnerTerms["source"] | "purchased", suppliers: readonly string[],
  claimIds: readonly string[], receivedAt: string, now: Date) {
  const { tenantId, workspaceId } = actor;
  const { source } = subject;
  const { target, quantity } = source;
  if (target.kind === "asset" && (claimIds.length !== 1 || !subject.registrationId
    || (await readAssetTransfers(tx, tenantId, workspaceId, [target.id], true)).length))
    throw new ConflictException("单件尚未签收或缺少唯一原登记");
  const references: PartnerReceipt["receiptReferences"] = [];
  for (const claimId of [...claimIds].sort()) {
    const original = await readExitClaim(tx, reads.acquisitions, tenantId, workspaceId, claimId, now.toISOString());
    if (!original) throw new ConflictException("原取得凭证尚未接收或已取消关联");
    const { claim, basis, line } = original;
    const portions = subject.portions?.filter(row => row.source.claimId === claimId) ?? [];
    const units = target.kind === "asset" ? 1 : portions.reduce((total, row) => total + row.quantity, 0);
    if (!suppliers.includes(basis.fields.supplierName) || basis.fields.source !== acquisitionSource
      || basis.fields.currency !== source.currency || line.itemGroupId !== source.itemGroupId || line.locationId !== target.locationId
      || claim.source.locationId !== target.locationId || claim.source.itemGroupId !== source.itemGroupId
      || Date.parse(claim.source.recordedAt) < Date.parse(receivedAt) || units <= 0 || units > claim.quantity
      || (target.kind === "asset" ? claim.source.assetId !== target.id || claim.source.id !== subject.registrationId
        : line.unit !== source.unit || portions.some(row => row.source.receiptId !== claim.source.id || row.source.acquisitionId !== basis.id
          || row.source.lineId !== line.id || row.source.receiptOperationId !== claim.source.operationId)))
      throw new ConflictException("接收的合作方、地点、品项、数量或原来源不相符");
    references.push({ acquisitionId: basis.id, revision: basis.revision, lineId: line.id, claimId, receiptId: claim.source.id, quantity: units });
  }
  if (references.reduce((n, row) => n + row.quantity, 0) !== quantity) throw new ConflictException("原接收未覆盖全部批次份额");
  return references;
}

type Replacement = Pick<PartnerReceipt, "target" | "receivedAt" | "quantity" | "replacesReceiptId" | "replacesAgreement">;

function verifyReplacement(prior: PartnerReceipt, replacement: Replacement, handovers: readonly PartnerHandover[]) {
  if (prior.target.kind !== replacement.target.kind || prior.quantity !== replacement.quantity
    || releasedQuantity(handovers) !== prior.quantity
    || handovers.some(row => row.type !== "return_to_owner" || Date.parse(row.handedOverAt) > Date.parse(replacement.receivedAt)))
    throw new ConflictException("替换须有同量且完整的原交回，不能重复替换或覆盖原接收");
}

/** 替代型号使用另一份已确认协议。原单只读，每次以当时的签收修订和当前两端权限核对。 */
export async function verifyPartnerReplacements<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, record: PartnerRecord, items: readonly Replacement[], receivingUnit?: string) {
  const replacements = items.filter(item => item.replacesAgreement);
  if (!replacements.length) return [];
  const ids = [...new Set(replacements.map(item => item.replacesAgreement!.id))];
  const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT * FROM rental_partner_agreements
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(ids)} AS JSONB)))`);
  if (rows.length !== ids.length) throw new NotFoundException("原替换协议不在当前范围");
  const originals = rows.map(row => decodePartner(actor, row));
  for (const original of originals) actor.visible(original.terms, original.createdBy);
  const history = await partnerHistories(tx, actor, originals);
  const prior = new Map<string, ReceiptSource>();
  const lastReturn = new Map<string, number>();
  for (const original of originals) {
    for (const receipt of original.receipts) prior.set(receipt.id, { record: original, receipt });
    // 原事件按修订递增，且每笔签收已逐一核对原交回，最后一笔也必须在引用版本内。
    for (const { input, revision } of history.get(original.id)!.timeline) {
      if (input.action === "return") lastReturn.set(input.receiptId, revision);
    }
  }
  const sources = replacements.map(item => {
    const ref = item.replacesAgreement!;
    const source = item.replacesReceiptId && prior.get(item.replacesReceiptId);
    if (!source || source.record.id !== ref.id || ref.id === record.id || source.record.operatorId !== record.operatorId
      || source.record.ownerName !== record.ownerName || source.record.terms.source !== record.terms.source
      || ref.revision > source.record.revision || receivingUnit !== undefined && ref.revision !== source.record.revision)
      throw partnerConflict();
    if ((lastReturn.get(source.receipt.id) ?? Infinity) > ref.revision) throw partnerConflict();
    return source;
  });
  const evidence = await partnerReceiptEvidence(tx, reads, actor, sources, new Date());
  if (evidence.conflicts.some(row => row.code === "source_changed")) throw partnerConflict();
  const byReceipt = new Map<string, PartnerHandover[]>();
  for (const handover of evidence.handovers) {
    const rows = byReceipt.get(handover.receiptId) ?? [];
    rows.push(handover);
    byReceipt.set(handover.receiptId, rows);
  }
  for (const [index, source] of sources.entries()) {
    const { receipt } = source;
    if (receivingUnit !== undefined && receipt.target.kind === "lot" && evidence.units.get(receipt.id) !== receivingUnit)
      throw new ConflictException("替换批次与原签收批次的计量单位不同");
    verifyReplacement(receipt, replacements[index], byReceipt.get(receipt.id) ?? []);
  }
  actor.current();
  return evidence.handovers;
}

export async function partnerReceive<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord, input: PartnerInput<"receive" | "inspect">, eventId: string, now: Date, evidence: PartnerEvidence) {
  if (record.status !== "active" || now.getTime() >= partnerGrantEnd(record.endAt, record.recalledAt)
    || await partnerIdentity(tx, actor, record.terms) !== record.partnerName) throw partnerConflict();
  if (input.action === "inspect") {
    const receipt = partnerReceipt(record, input.receiptId);
    if (receipt.acceptedAt || now.getTime() >= partnerGrantEnd(record.endAt, record.recalledAt, receipt.recalledAt)
      || Date.parse(input.inspectedAt) > now.getTime()
      || Date.parse(input.inspectedAt) < Date.parse(receipt.receivedAt)) throw partnerConflict();
    await receiveSource(tx, reads, actor, record, receipt, now);
    receipt.acceptedAt = new Date(input.inspectedAt).toISOString();
    return;
  }
  const { handovers, units } = evidence;
  const { target, quantity, receivedAt, replacesReceiptId, replacesAgreement } = input;
  if (replacesAgreement && (!replacesReceiptId || replacesAgreement.id === record.id)) throw partnerConflict();
  if (receiptPeak(record, handovers, receivedAt, now) + quantity > record.plannedQuantity)
    throw new ConflictException("本次到货与原接收重叠，超过协议确认数量");
  const { receiptReferences, unit } = await receiveSource(tx, reads, actor, record, input, now);
  if (replacesReceiptId) {
    if (target.kind === "asset") {
      const facts = await assetReentryFacts(tx, actor.tenantId, actor.workspaceId, [target.id]);
      if (facts.get(target.id)?.reentryExitId) throw new ConflictException("原件再次入库须沿原签退接续权属，不能作为替换件");
    }
    const exits = replacesAgreement ? await verifyPartnerReplacements(tx, reads, actor, record, [input], unit)
      : handovers.filter(row => row.receiptId === replacesReceiptId);
    if (!replacesAgreement) {
      const original = partnerReceipt(record, replacesReceiptId);
      if (evidence.conflicts.some(row => row.receiptId === original.id && row.code === "source_changed")) throw partnerConflict();
      if (target.kind === "lot" && units.get(original.id) !== unit)
        throw new ConflictException("替换批次与原签收批次的计量单位不同");
      verifyReplacement(original, input, exits);
    }
    // 替换须占用全部原签退。原机再登记到权属核定之间也要保护其交接，避免被另一份协议抢占。
    const used = await tx.$queryRaw<{ id: string }[]>(sql`SELECT id FROM rental_partner_events
      WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
        AND (action='receive' AND body#>>'{input,replacesReceiptId}'=${replacesReceiptId}
          OR action='reenter' AND body#>>'{input,receiptId}'=${replacesReceiptId})
      UNION ALL SELECT e.id FROM rental_partner_events e
        CROSS JOIN LATERAL jsonb_array_elements(e.body#>'{input,ownershipChanges}') item
      WHERE e."tenantId"=${actor.tenantId} AND e."workspaceId"=${actor.workspaceId}
        AND e."agreementId"=${replacesAgreement?.id ?? record.id} AND e.action IN ('return','terminate')
        AND item->>'exitId' IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(exits.map(row => row.exitId))} AS jsonb))) LIMIT 1`);
    if (used.length) throw new ConflictException("原接收已办理替换或权属接续，请核对原件");
  }
  record.receivedQuantity += quantity;
  record.receipts.push({ id: eventId, target, quantity, receivedAt: new Date(receivedAt).toISOString(), recordedAt: now.toISOString(), receiptReferences,
    acceptedAt: input.condition === "accepted" ? now.toISOString() : null, recalledAt: null, replacesReceiptId,
    ...(replacesAgreement && { replacesAgreement }), returns: [] });
}

export function partnerReturn(record: PartnerRecord, input: PartnerInput<"return">, handovers: PartnerHandover[]) {
  const receipt = partnerReceipt(record, input.receiptId);
  const exit = handovers.find(row => row.receiptId === receipt.id && row.exitId === input.exitId);
  if (!exit?.awaitingAcknowledgement || exit.quantity !== input.quantity || exit.exitRevision !== input.exitRevision
    || !partnerReturnLocation(record.terms, exit.locationId))
    throw new ConflictException("退回须与原所有权人、实物处置、签收数量及交接修订一致");
  record.returnedQuantity += input.quantity;
  receipt.returns.push({ exitId: exit.exitId, exitRevision: input.exitRevision, quantity: input.quantity, handedOverAt: exit.handedOverAt,
    locationId: exit.locationId, condition: input.condition, evidenceReference: input.evidenceReference, attachmentReferences: input.attachmentReferences });
}

/** 分批归还拆出已还行，预订到期不能代替实物交回。旧版锁定的换入件沿原归还口径视为实领。
 * 单件按原 ID，数量沿原预订、分配地点和履约地点定位，只返回受权对象和池的冲突类别。 */
async function assignedResources(tx: RentalCoreFactTransaction, { tenantId, workspaceId }: PartnerActor,
  single: string[], pools: PartnerPool[]) {
  type Resource = { picked: boolean } & ({ assetId: string } | { assetId: null } & PartnerPool);
  const picked = sql`(a.status='picked_up' OR a.status='locked' AND NULLIF(a.metadata->>'exchangeId','') IS NOT NULL)`;
  const queries = [];
  if (single.length) queries.push(sql`
    SELECT DISTINCT a."assetId",NULL::text AS "itemGroupId",NULL::text AS "locationId",${picked} AS picked
    FROM rental_allocations a JOIN rental_orders o ON o.id=a."orderId"
    WHERE o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
      AND a."assetId" IN (${join(single)}) AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})`);
  if (pools.length) queries.push(sql`
    SELECT DISTINCT NULL::text AS "assetId",p."itemGroupId",p."locationId",${picked} AS picked
    FROM jsonb_to_recordset(CAST(${JSON.stringify(pools)} AS jsonb)) AS p("itemGroupId" text,"locationId" text)
    JOIN rental_allocations a ON a."itemGroupId"=p."itemGroupId" AND a."assetId" IS NULL
      AND a.quantity>0 AND a.status IN (${join(ACTIVE_ASSIGNMENTS)})
    JOIN rental_orders o ON o.id=a."orderId" AND o."tenantId"=${tenantId} AND o."workspaceId"=${workspaceId}
    LEFT JOIN rental_reservations r ON r."tenantId"=o."tenantId" AND r."workspaceId"=o."workspaceId"
      AND r."orderId"=o.id AND r."orderLineId"=a."orderLineId" AND r."itemGroupId"=a."itemGroupId"
      AND (a.metadata->>'reservationId' IS NULL OR r.id=a.metadata->>'reservationId')
    WHERE COALESCE(r."locationId",a.metadata->>'locationId',o."fulfillmentLocationId")=p."locationId"`);
  return queries.length ? tx.$queryRaw<Resource[]>(join(queries, " UNION ALL ")) : [];
}

/** 归还缓冲、在途和原单已分配但未领取的实物都要保留。数量订单没有逐批证据时只提示同池占用。 */
async function custodyConflicts(tx: RentalCoreFactTransaction, actor: PartnerActor, pending: ReceiptSource[],
  locations: Map<string, string>, now: Date) {
  const conflicts: PartnerAgreement["conflicts"] = [];
  if (!pending.length) return conflicts;
  const { tenantId, workspaceId } = actor;
  const single = pending.flatMap(({ receipt: { target } }) => target.kind === "asset" ? [target.id] : []);
  const lotPools = new Map<string, PartnerPool>();
  for (const { record, receipt } of pending) {
    if (receipt.target.kind !== "lot") continue;
    const locationId = locations.get(receipt.id);
    if (!locationId) throw invalidPartner();
    const pool = { locationId, itemGroupId: record.itemGroupId };
    lotPools.set(partnerPoolKey(pool), pool);
  }
  const controls = new Set((await readAssetControls(tx, tenantId, workspaceId, single, true)).map(row => row.assetId));
  const transfers = new Set((await readAssetTransfers(tx, tenantId, workspaceId, single, true)).map(row => row.assetId));
  const pools = new Set<string>(), reserved = new Set<string>(), picked = new Set<string>();
  const reservations = await readOrderReservations(tx, tenantId, workspaceId, now, {
    itemGroupIds: [...new Set(pending.map(row => row.record.itemGroupId))], locationIds: [...new Set(locations.values())]
  });
  for (const row of reservations) {
    if (row.quantity <= 0 || Date.parse(row.endAt) <= now.getTime()) continue;
    const assigned = new Set(row.assetIds);
    for (const id of assigned) reserved.add(id);
    if (assigned.size < row.quantity) pools.add(partnerPoolKey(row));
  }
  const pickedPools = new Set<string>(), quantities = [...lotPools.values()];
  for (const row of await assignedResources(tx, actor, single, quantities)) {
    if (row.assetId === null) (row.picked ? pickedPools : pools).add(partnerPoolKey(row));
    else (row.picked ? picked : reserved).add(row.assetId);
  }
  const resources = [{ assetId: { in: single } }, ...quantities.map(pool => ({ ...pool, assetId: null }))];
  const select = { assetId: true, locationId: true, itemGroupId: true } as const;
  const works = await tx.rentalWorkOrder.findMany({ where: { tenantId, workspaceId, OR: resources,
    status: { notIn: ["completed", "cancelled", "rejected"] } }, select });
  const dispositions = await tx.rentalStockDisposition.findMany({ where: { tenantId, workspaceId, OR: resources,
    status: { notIn: ["restored", "written_off"] } }, select });
  const resourceKey = (row: typeof works[number]) => row.assetId ?? partnerPoolKey(row);
  const open = new Set(works.map(resourceKey)), blocked = new Set(dispositions.map(resourceKey));
  for (const { record, receipt: { target, id: receiptId } } of pending) {
    const id = target.kind === "asset" ? target.id : null;
    const locationId = locations.get(receiptId);
    if (!locationId) throw invalidPartner();
    const pool = partnerPoolKey({ locationId, itemGroupId: record.itemGroupId });
    const add = (code: PartnerAgreement["conflicts"][number]["code"], poolOnly = false) =>
      conflicts.push(poolOnly ? { receiptId, code, poolOnly: true } : { receiptId, code });
    if (id && transfers.has(id)) add("in_transit");
    if (id && controls.has(id)) add("control");
    if (id && picked.has(id)) add("in_use");
    if (!id && pickedPools.has(pool)) add("in_use", true);
    if (open.has(id ?? pool)) add("work_order", !id);
    if (blocked.has(id ?? pool)) add("disposition", !id);
    if (id && reserved.has(id)) add("reservation");
    else if (pools.has(pool)) add("reservation", true);
  }
  return conflicts;
}

/** 只传当前主体可读的原件。冲突只报告类别，禁止把同池未分配预约指为已确定的单件占用。 */
export async function partnerEvidence<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>, actor: PartnerActor,
  record: PartnerRecord, receipts: readonly PartnerReceipt[] = record.receipts) {
  const evidence = await partnerReceiptEvidence(tx, reads, actor, receipts.map(receipt => ({ record, receipt })), new Date());
  const received = receipts.reduce((total, row) => total + row.quantity, 0);
  if (received - releasedQuantity(evidence.handovers) > record.plannedQuantity) throw invalidPartner();
  return { conflicts: evidence.conflicts, handovers: evidence.handovers, units: evidence.units };
}

export type PartnerEvidence = Awaited<ReturnType<typeof partnerEvidence>>;

/** 原协议详情与跨协议实物清单共用批读。数量型占用以地点和型号分池，逐笔接收只核自身原件。 */
export async function partnerReceiptEvidence<Tx extends RentalCoreFactTransaction>(tx: Tx, reads: PartnerSources<Tx>,
  actor: PartnerActor, items: ReceiptSource[], now: Date) {
  const { tenantId } = actor;
  const conflicts: PartnerAgreement["conflicts"] = [];
  const locations = new Map<string, string>(), units = new Map<string, string>();
  if (!items.length) return { conflicts, handovers: [] as PartnerHandover[], locations, units };
  const claims = items.flatMap(({ receipt }) => receipt.receiptReferences);
  const docs = await reads.acquisitions.receiptCostDocuments(tx, tenantId, claims);
  await reads.acquisitions.verifyCostReceipts(tx, tenantId, [...docs.values()].map(row => row.claim));
  const byKind = (kind: PartnerReceipt["target"]["kind"]) => new Map(items.filter(row => row.receipt.target.kind === kind)
    .map(row => [row.receipt.target.id, row]));
  const assets = byKind("asset"), batches = byKind("lot");
  if (assets.size + batches.size !== items.length) throw invalidPartner();
  const single = [...assets.keys()], lots = [...batches.keys()];
  const changed = new Set<string>();
  for (let i = 0; i < single.length; i += 100) {
    const batch = await reads.profiles.accountingSources(tx, tenantId, single.slice(i, i + 100));
    for (const [id, { member, profile }] of batch) {
      const { receipt, record } = assets.get(id)!;
      locations.set(receipt.id, member.locationId);
      if (!partnerReturnLocation(record.terms, member.locationId) || member.itemGroupId !== record.itemGroupId
        || profile.currency !== record.terms.currency || profile.ownerKind !== "external"
        || profile.source !== record.terms.source || profile.ownerName !== record.ownerName) changed.add(receipt.id);
    }
  }
  for (let i = 0; i < lots.length; i += 100) {
    const batch = await reads.lots.timeSources(tx, tenantId, lots.slice(i, i + 100));
    for (const row of batch) {
      const { receipt, record } = batches.get(row.id)!;
      locations.set(receipt.id, row.locationId);
      units.set(receipt.id, row.unit);
      if (row.effectiveTo || row.locationId !== record.locationId || row.itemGroupId !== record.itemGroupId
        || row.owner.name !== record.ownerName || row.currency !== record.terms.currency) changed.add(receipt.id);
    }
  }
  const handovers = await partnerHandovers(tx, actor, items);
  const completed = new Set(handovers.filter(row => !row.remainingQuantity).map(row => row.receiptId));
  for (const { record, receipt } of items) {
    const receiptId = receipt.id;
    if (changed.has(receiptId) || receipt.receiptReferences.some(ref => {
      const link = docs.get(ref.claimId);
      if (!link) throw invalidPartner();
      return link.claim.status !== "active" || link.claim.source.id !== ref.receiptId || link.record.id !== ref.acquisitionId
        || link.claim.lineId !== ref.lineId || link.claim.quantity < ref.quantity || link.record.fields.currency !== record.terms.currency
        || link.record.fields.source !== record.terms.source || link.record.fields.supplierName !== record.partnerName;
    })) conflicts.push({ receiptId, code: "source_changed" });
  }
  const pending = items.filter(row => !completed.has(row.receipt.id));
  const custody = await custodyConflicts(tx, actor, pending, locations, now);
  return { conflicts: conflicts.concat(custody), handovers, locations, units };
}
