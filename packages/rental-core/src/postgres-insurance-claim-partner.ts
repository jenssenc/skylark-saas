/** 理赔只读原合作责任、冻结结算行与原付款。调用方持原事务；本读口复核案件、实物、财务和协议权限。
 * 付款只归属结算行，同一行供多个损失引用时仍只返回一次，不能推定逐损失已获补偿。 */
import { BadRequestException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { assetProfileId } from "./asset-operating-profile";
import type { PartnerSettlement } from "./partner-assets";
import type { InsuranceClaimPartnerLine, InsuranceClaimPartnerSources } from "./insurance-claim";
export type { InsuranceClaimPartnerReference, InsuranceClaimPartnerLine, InsuranceClaimPartnerSources } from "./insurance-claim";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import type { PartnerSources } from "./postgres-partner-receiving";
import { partnerEvidence } from "./postgres-partner-receiving";
import { partnerBases } from "./postgres-partner-settlement";
import { partnerHistories, type AgreementRow, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";
import { partnerPaymentPosition } from "./partner-payments";
import { partnerClaimResolutions, partnerLossKey, partnerClaimCostKey, partnerClaimPeriodKey, partnerOriginalLossKey } from "./partner-claim-reference";
import { partnerClaimCurrentLines, partnerClaimUsage, readPartnerClaimUsage, visiblePartnerClaimRecords } from "./postgres-partner-claim-usage";
import { partnerClaimBook, partnerClaimCurrentDeduction, partnerClaimHolding, partnerClaimItem, partnerClaimTerms,
  type PartnerClaimHistory } from "./postgres-insurance-claim-partner-references";
import { requestFingerprint } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Line = PartnerSettlement["lines"][number];
type Dependencies<Tx extends RentalCoreFactTransaction> = { reads: PartnerSources<Tx>; accounting: RentalAssetAccountingRepository<Tx> };
const invalid = () => new ServiceUnavailableException("合作损失引用与原结算依据不一致");
const lineKey = (agreementId: string, settlementId: string, lineId: string) => JSON.stringify([agreementId, settlementId, lineId]);

function lineProjection(actor: PartnerActor, record: PartnerRecord, bill: PartnerSettlement, line: Line, history: PartnerClaimHistory): InsuranceClaimPartnerLine {
  const fee = history.versions.find(version => version.revision === bill.termsRevision)?.terms.fee;
  if (!fee) throw invalid();
  const position = partnerPaymentPosition(bill);
  const paid = actor.seeAccount ? position.paidByLine.get(line.id) ?? null : null;
  const revisions = new Map(history.timeline.map(event => [event.eventId, event.revision]));
  const payments = actor.seeAccount ? bill.payments.flatMap(payment => {
    const share = payment.allocations.find(row => row.lineId === line.id);
    if (!share) return [];
    const revision = revisions.get(payment.id);
    if (!revision) throw invalid();
    return [{ id: payment.id, revision, action: payment.action, originalPaymentId: payment.paymentId,
      amount: share.amount, paymentAmount: payment.amount, currency: payment.currency,
      occurredAt: payment.occurredAt, recordedAt: payment.recordedAt }];
  }) : null;
  const gaps = new Set(line.gaps);
  if (!actor.seeAccount) gaps.add("payment_details_restricted");
  else {
    if (paid !== null) gaps.add("settlement_payment_not_allocated_to_loss");
    else if (line.confirmed && line.difference !== null && line.difference !== 0) gaps.add("payment_unverified");
    if (position.overpaid.has(line.id)) gaps.add("payment_overpaid");
  }
  return { key: lineKey(record.id, bill.id, line.id), agreementId: record.id, agreementRevision: record.revision,
    receiptId: line.receiptId, settlementId: bill.id, lineId: line.id, target: { ...line.target }, month: bill.month,
    currency: bill.currency, termsRevision: bill.termsRevision, status: bill.status, disputed: line.disputed,
    confirmed: line.confirmed, confirmedAt: line.confirmed ? bill.confirmedAt : null, fee: { ...fee }, base: line.base,
    share: line.share ? { ...line.share } : null, deductions: line.deductions, payable: line.payable,
    // 逐笔付款被裁剪时，净已付、待付和付款状态须沿同一读权投影。
    previouslyConfirmed: line.previouslyConfirmed, difference: line.difference, paid, outstanding: actor.seeAccount && line.confirmed && line.difference !== null
      && (paid !== null || line.difference === 0)
      ? sumMoney([line.difference, -(paid ?? 0)]) : null,
    sources: line.sources.map(({ kind, sourceId, key, revision, amount, occurredAt, recordedAt, workIncludedTax }) =>
      ({ kind, sourceId, key, revision, amount, occurredAt, recordedAt, ...(workIncludedTax !== undefined && { workIncludedTax }) })),
    payments, amountScope: "settlement_line", gaps: [...gaps].sort() };
}

/** 只用冻结的领取份额定位协议标的。租金缺证不会删除已经证实的实物事实。 */
async function holdingProofs<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, records: PartnerRecord[], histories: Map<string, PartnerClaimHistory>, orderId: string, caseId: string) {
  let from = Infinity, until = -Infinity;
  const selected = { asset: new Set<string>(), lot: new Set<string>() };
  for (const record of records) {
    const lines = new Map(record.settlements.flatMap(bill => bill.lines.map(line => [line.id, line] as const)));
    for (const resolution of partnerClaimResolutions(histories.get(record.id)!.timeline)) {
      for (const ref of resolution.references) {
        if (ref.orderId !== orderId || ref.caseId !== caseId) continue;
        const line = lines.get(resolution.lineId);
        if (!line) throw invalid();
        selected[line.target.kind].add(line.target.id);
        from = Math.min(from, Date.parse(ref.incidentAt));
        until = Math.max(until, Date.parse(ref.incidentAt));
      }
    }
  }
  const result = new Map<string, AccountingRentalHandovers>();
  if (from === Infinity) return result;
  const now = Date.now(), end = until + 1;
  from -= 1;
  if (!(from < end && end <= now)) throw invalid();
  const window = { startAt: new Date(from).toISOString(), endAt: new Date(end).toISOString(), asOf: new Date(now).toISOString() };
  for (const kind of ["asset", "lot"] as const) {
    const ids = [...selected[kind]].sort();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = await accounting.rentalHandovers(tx, actor.tenantId, kind, ids.slice(offset, offset + 100), window);
      for (const [id, proof] of batch) result.set(JSON.stringify([kind, id]), proof);
    }
  }
  return result;
}

/** 调用方从原 PART repository 取得 actor 并核当前权益。案件、原订单和所有候选协议仍在本事务重新核权。 */
export async function readInsuranceClaimPartnerSources<Tx extends RentalCoreFactTransaction>(tx: Tx, actor: PartnerActor,
  orderId: string, caseId: string, deps: Dependencies<Tx>): Promise<InsuranceClaimPartnerSources> {
  if (!tx || "$transaction" in tx) throw new BadRequestException("合作责任原件须沿调用方原事务读取");
  actor.current();
  if (!assetProfileId.safeParse(orderId).success || !assetProfileId.safeParse(caseId).success)
    throw new BadRequestException("原订单或损失案件引用无效");
  if (!actor.seeSettlement) throw new ForbiddenException("合作责任勾稽需原合作结算及财务读取授权");
  const book = await partnerClaimBook(tx, actor, orderId);
  const group = book.groups.get(caseId);
  if (!group) throw new NotFoundException("原损失案件不在当前范围");
  const rows = await tx.$queryRaw<AgreementRow[]>(sql`SELECT a.* FROM rental_partner_agreements a
    WHERE a."tenantId"=${actor.tenantId} AND a."workspaceId"=${actor.workspaceId} AND EXISTS (
      SELECT 1 FROM rental_partner_events e CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.body#>'{input,claimReferences}')='array'
          THEN e.body#>'{input,claimReferences}' ELSE '[]'::jsonb END) ref
      WHERE e."tenantId"=a."tenantId" AND e."workspaceId"=a."workspaceId" AND e."agreementId"=a.id AND e.action='resolve'
        AND ref->>'orderId'=${orderId} AND ref->>'caseId'=${caseId}) ORDER BY a.id LIMIT 501`);
  if (rows.length > 500) throw invalid();
  const visible = visiblePartnerClaimRecords(actor, rows), { records } = visible;
  const histories = await partnerHistories(tx, actor, records);
  const workIds = records.flatMap(record => partnerClaimResolutions(histories.get(record.id)!.timeline)
    .flatMap(row => row.references.filter(ref => ref.orderId === orderId && ref.caseId === caseId)
      .map(ref => ref.deduction.sourceId)));
  const shared = await readPartnerClaimUsage(tx, actor, records.map(record => ({ record, history: histories.get(record.id)! })),
    workIds, [orderId]);
  const usage = partnerClaimUsage(shared.entries), restricted = visible.restricted || shared.restricted;
  const proofs = await holdingProofs(tx, deps.accounting, actor, records, histories, orderId, caseId);
  const losses = new Map<string, InsuranceClaimPartnerSources["losses"][number]>(group.items.map(item => [
    partnerLossKey({ orderId, caseId, source: item }), { source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex },
      allocationId: item.allocationId, quantity: item.quantity, assessed: item.assessed, liability: item.liability,
      references: [], gaps: [...item.gaps] }
  ]));
  const lines = new Map<string, InsuranceClaimPartnerLine>();
  const versions: Array<{ id: string; revision: number; proof: string[];
    basis: Array<{ target: string; revisions: string[] }> }> = [];
  for (const record of records) {
    const history = histories.get(record.id)!;
    const physical = await partnerEvidence(tx, deps.reads, actor, record);
    const basis = await partnerBases(tx, deps.accounting, actor, record, new Date());
    const bills = new Map(record.settlements.flatMap(bill => bill.lines.map(line => [line.id, { bill, line }] as const)));
    const resolutions = partnerClaimResolutions(history.timeline);
    const latest = new Map<string, (typeof resolutions)[number]>();
    for (const resolution of resolutions) latest.set(resolution.lineId, resolution);
    const currentLines = partnerClaimCurrentLines(record, history);
    for (const { event, lineId, references } of resolutions) {
      const { bill, line } = bills.get(lineId) ?? {};
      if (!bill || !line) throw invalid();
      for (const reference of references) {
        if (reference.orderId !== orderId || reference.caseId !== caseId) continue;
        const loss = losses.get(partnerLossKey(reference));
        if (!loss) throw invalid();
        const key = lineKey(record.id, bill.id, line.id);
        if (!lines.has(key)) lines.set(key, lineProjection(actor, record, bill, line, history));
        const item = partnerClaimItem(book, reference), original = partnerClaimCurrentDeduction(history, bill.month, line, reference);
        const receipt = record.receipts.find(row => row.id === line.receiptId);
        const facts = basis.all.get(JSON.stringify([line.target.kind, line.target.id]));
        const gaps = new Set<string>();
        if (restricted) gaps.add("partner_sources_restricted");
        if (!item) gaps.add("loss_revision_changed");
        if (!receipt || !partnerClaimTerms(record, history, receipt, reference)) gaps.add("agreement_period_unverified");
        if (item && !partnerClaimHolding(proofs.get(JSON.stringify([line.target.kind, line.target.id])), orderId, item, reference))
          gaps.add("allocation_unverified");
        if (physical.conflicts.some(row => row.receiptId === line.receiptId && row.code === "source_changed")) gaps.add("partner_source_changed");
        if (!original || !facts || bill.currency !== book.view.currency || !facts.entries.some(row => row.source === "work_order"
          && row.sourceId === original.sourceId && row.key === original.key && row.revision === original.revision
          && row.month === bill.month && row.amount === original.amount)) gaps.add("deduction_source_changed");
        const state = latest.get(line.id)?.event.eventId !== event.eventId || bill.status === "superseded"
          || !line.confirmed && !currentLines.has(line.id) ? "superseded"
          : line.disputed ? "disputed" : "resolved";
        const costKey = partnerClaimCostKey(line.target, reference.deduction.sourceId);
        const periodKey = partnerClaimPeriodKey(line.target, bill.month, reference.deduction);
        const limit = facts?.costs.find(cost => cost.kind === "work_order" && cost.classification === "expense"
          && cost.id === reference.deduction.sourceId)?.amount;
        if (limit === undefined) gaps.add("deduction_source_changed");
        const currencies = usage.costCurrencies.get(costKey);
        if (state !== "superseded" && (usage.invalidCosts.has(costKey) || !currencies
          || currencies.size !== 1 || !currencies.has(bill.currency))) gaps.add("deduction_source_changed");
        if (state !== "superseded" && (limit !== undefined && ((usage.allocatedCosts.get(costKey) ?? 0) > limit
          || (usage.deductedCosts.get(costKey) ?? 0) > limit) || original && ((usage.allocatedPeriods.get(periodKey) ?? 0) > original.amount
          || (usage.deductedPeriods.get(periodKey) ?? 0) > original.amount)))
          gaps.add("deduction_share_overallocated");
        loss.references.push({ lineKey: key, revision: event.revision, operationId: event.operationId, recordedAt: event.recordedAt,
          termsRevision: reference.termsRevision, caseRevision: reference.caseRevision, inspectionRevision: reference.inspectionRevision,
          sourceVersion: reference.sourceVersion, incidentAt: reference.incidentAt, allocationId: reference.allocationId,
          quantity: reference.quantity, amount: reference.amount, deduction: { ...reference.deduction }, state, gaps: [...gaps].sort() });
      }
    }
    // 原费用再次改版时，即使金额和待核提示相同，也须改变本次勾稽版本。
    versions.push({ id: record.id, revision: record.revision, proof: [...new Set(record.receipts.map(receipt =>
      proofs.get(JSON.stringify([receipt.target.kind, receipt.target.id]))?.factsVersion).filter((value): value is string => !!value))].sort(),
      basis: [...basis.all].map(([target, facts]) => ({ target, revisions: [...new Set(facts.revisions)].sort() }))
        .sort((a, b) => a.target.localeCompare(b.target)) });
  }
  const result = [...losses.values()];
  for (const loss of result) {
    const active = loss.references.filter(ref => ref.state !== "superseded");
    if (restricted) loss.gaps.push("partner_sources_restricted");
    if (loss.assessed !== null && (usage.losses.get(partnerOriginalLossKey({ orderId, source: loss.source })) ?? 0) > loss.assessed) {
      for (const ref of active) ref.gaps = [...new Set([...ref.gaps, "loss_responsibility_overallocated"])].sort();
      loss.gaps.push("loss_responsibility_overallocated");
    }
    loss.references.sort((a, b) => a.lineKey.localeCompare(b.lineKey) || a.revision - b.revision);
    if (!loss.references.some(ref => ref.state === "resolved")) loss.gaps.push("partner_responsibility_unverified");
    if (loss.references.some(ref => ref.state !== "superseded" && ref.gaps.length)) loss.gaps.push("partner_evidence_changed");
    loss.gaps = [...new Set(loss.gaps)].sort();
  }
  result.sort((a, b) => a.source.inspectionId.localeCompare(b.source.inspectionId) || a.source.exceptionIndex - b.source.exceptionIndex);
  const lineRows = [...lines.values()].sort((a, b) => a.key.localeCompare(b.key));
  const sourceVersion = requestFingerprint({ orderId, caseId, source: book.view.sourceVersion, revision: group.target.revision,
    scope: { userId: actor.userId, own: actor.own, locations: actor.locations && [...actor.locations].sort(), seeAccount: actor.seeAccount },
    versions, usage: shared.entries.map(({ record }) => ({ id: record.id, revision: record.revision }))
      .sort((a, b) => a.id.localeCompare(b.id)), restricted, losses: result, lines: lineRows });
  actor.current();
  return { orderId, caseId, currency: book.view.currency, sourceVersion, losses: result, lines: lineRows };
}
