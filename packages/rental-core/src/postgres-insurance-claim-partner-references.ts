/** 合作责任只挂接已核异常、当时协议和原冻结扣项。此处核原件关系，不裁定客户责任或生成付款。 */
import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { PartnerClaimReference, PartnerReceipt, PartnerSettlement, PartnerSettlementLine } from "./partner-assets";
import type { InspectionClaimItem } from "./inspection-claims";
import { inspectionClaimBook } from "./postgres-inspection-claims";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { AccountingRentalHandovers } from "./postgres-asset-accounting-handovers";
import type { AccountingWorkBasis, accountingSources } from "./postgres-asset-accounting-sources";
import type { PartnerActor, PartnerRecord, partnerHistory } from "./postgres-partner-storage";
import { partnerClaimLineValid, partnerDeductionKey, partnerClaimCostKey, partnerClaimPeriodKey, partnerOriginalLossKey } from "./partner-claim-reference";
import { partnerClaimCurrentLines, partnerClaimUsage, readPartnerClaimUsage } from "./postgres-partner-claim-usage";
import { WorkCostRecord } from "./work-order-costs";

export type PartnerClaimHistory = Awaited<ReturnType<typeof partnerHistory>>;
export type PartnerClaimBook = Awaited<ReturnType<typeof inspectionClaimBook>>;
type Line = PartnerSettlement["lines"][number];
type Basis = AccountingWorkBasis | Awaited<ReturnType<typeof accountingSources>>;
const mismatch = () => new ConflictException("原损失、合作条款、接收份额或冻结扣项已变化，请核对原件");

/** 案件原读口实际只消费 $queryRaw。复用同一事务及原 ACL，类型适配不扩大本读口的存储能力。 */
export function partnerClaimBook(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, actor: PartnerActor, orderId: string) {
  return inspectionClaimBook(tx as Prisma.TransactionClient, { tenantId: actor.tenantId, workspaceId: actor.workspaceId,
    userId: actor.userId, manage: false }, orderId);
}

/** 改挂、清除及原号回读仍须具备所引案件和原订单的当前读权。 */
export async function partnerClaimBooks(tx: Pick<RentalCoreFactTransaction, "$queryRaw">, actor: PartnerActor,
  references: readonly PartnerClaimReference[]) {
  const books = new Map<string, PartnerClaimBook>();
  for (const reference of references) {
    let book = books.get(reference.orderId);
    if (!book) {
      book = await partnerClaimBook(tx, actor, reference.orderId);
      books.set(reference.orderId, book);
    }
    if (!book.groups.has(reference.caseId)) throw mismatch();
  }
  return books;
}

export function partnerClaimDeduction(line: PartnerSettlementLine, reference: PartnerClaimReference) {
  const rows = line.sources.filter(source => source.kind === "work_order"
    && partnerDeductionKey(source) === partnerDeductionKey(reference.deduction));
  return rows.length === 1 ? rows[0] : null;
}

/** 旧确认责任可继续引用仍被当前确认保留的原扣项，费用被更正时保留原引用并转待核。 */
export function partnerClaimCurrentDeduction(history: PartnerClaimHistory, month: string, line: PartnerSettlementLine & { confirmed: boolean },
  reference: PartnerClaimReference) {
  const original = partnerClaimDeduction(line, reference);
  if (!original) return null;
  const current = history.confirmed.get(line.receiptId)?.byMonth.get(month);
  if (line.confirmed && !current?.sources.some(row => row.kind === "work_order"
    && partnerDeductionKey(row) === partnerDeductionKey(original) && row.amount === original.amount
    && row.occurredAt === original.occurredAt && row.recordedAt === original.recordedAt
    && row.workIncludedTax === original.workIncludedTax)) return null;
  return original;
}

/** 当时双方已确认且已验收的原条款。后续续签、召回或当前所有人不替代事故时的授权。 */
export function partnerClaimTerms(record: PartnerRecord, history: PartnerClaimHistory, receipt: PartnerReceipt, reference: PartnerClaimReference) {
  const at = Date.parse(reference.incidentAt);
  const version = history.versions.filter(row => Date.parse(row.recordedAt) <= at).at(-1);
  const terms = version?.terms;
  if (!version || !terms || version.revision !== reference.termsRevision || terms.fee?.deduction === "none" || !terms.fee
    || !(Date.parse(terms.startAt) <= at && at < Date.parse(terms.endAt))
    || !(Date.parse(receipt.receivedAt) <= at && (history.accepted.get(receipt.id) ?? Infinity) <= at)
    || history.timeline.some(row => Date.parse(row.recordedAt) <= at && (row.input.action === "terminate"
      || row.input.action === "recall" && (row.input.receiptId === null || row.input.receiptId === receipt.id))
      && Date.parse(row.input.effectiveAt) <= at)
    || terms.currency !== record.terms.currency || terms.itemGroupId !== record.itemGroupId) return null;
  return version;
}

export function partnerClaimItem(book: PartnerClaimBook, reference: PartnerClaimReference) {
  const group = book.groups.get(reference.caseId);
  const item = group?.items.find(row => row.inspectionId === reference.source.inspectionId
    && row.exceptionIndex === reference.source.exceptionIndex);
  const at = item?.incidentAt ?? group?.target.timing?.occurredAt;
  if (!group || !item || group.target.revision !== reference.caseRevision || item.revision !== reference.inspectionRevision
    || book.view.sourceVersion !== reference.sourceVersion || !at || Date.parse(at) !== Date.parse(reference.incidentAt)
    || item.incidentAt && group.target.timing && Date.parse(item.incidentAt) !== Date.parse(group.target.timing.occurredAt)
    || item.allocationId !== reference.allocationId || item.quantity === null || reference.quantity > item.quantity
    || item.review === "pending" || item.assessed === null || item.liability === null || item.liability === "undetermined"
    || item.gaps.some(code => ["incident_conflict", "allocation_unknown", "charge_unverified"].includes(code))
    || item.incidentNotBefore && Date.parse(reference.incidentAt) < Date.parse(item.incidentNotBefore)
    || Date.parse(reference.incidentAt) > Date.parse(item.discoveredAt) || reference.amount > item.assessed) return null;
  return item;
}

export function partnerClaimHolding(proof: AccountingRentalHandovers | undefined, orderId: string, item: InspectionClaimItem,
  reference: PartnerClaimReference) {
  const at = Date.parse(reference.incidentAt);
  if (!proof || proof.gaps.some(gap => Date.parse(gap.startAt) <= at && at < Date.parse(gap.endAt)
    && !["rent_confirmation_missing", "activation_missing", "status_missing"].includes(gap.reason))) return false;
  const rows = proof.entries.filter(row => row.orderId === orderId && row.allocationId === reference.allocationId
    && row.itemGroupId === item.itemGroupId && Date.parse(row.pickup.pickedUpAt) <= at
    && (!row.returned || at <= Date.parse(row.returned.occurredAt)));
  return rows.length === 1 && reference.quantity <= rows[0].quantity
    && (proof.target.kind !== "asset" || proof.target.id === item.assetId);
}

export function partnerClaimFrozenLine(record: PartnerRecord, bill: PartnerSettlement, line: Line,
  references: readonly PartnerClaimReference[]) {
  const receipt = record.receipts.find(row => row.id === line.receiptId);
  if (!receipt || record.terms.fee.deduction === "none" || line.gaps.length || line.deductions === null
    || receipt.target.kind !== line.target.kind || receipt.target.id !== line.target.id) throw mismatch();
  if (!partnerClaimLineValid(line, references) || bill.currency !== record.terms.currency) throw mismatch();
  return receipt;
}

export async function verifyPartnerClaimReferences<Tx extends RentalCoreFactTransaction>(tx: Tx,
  accounting: RentalAssetAccountingRepository<Tx>, actor: PartnerActor, record: PartnerRecord, bill: PartnerSettlement,
  line: Line, references: readonly PartnerClaimReference[], history: PartnerClaimHistory, basis: Map<string, Basis>, now: Date) {
  if (!references.length) return;
  const receipt = partnerClaimFrozenLine(record, bill, line, references);
  if (!line.confirmed && !partnerClaimCurrentLines(record, history).has(line.id)) throw mismatch();
  const facts = basis.get(JSON.stringify([line.target.kind, line.target.id]));
  if (!facts) throw mismatch();
  const books = await partnerClaimBooks(tx, actor, references);
  const start = Math.min(...references.map(row => Date.parse(row.incidentAt)));
  const end = Math.max(...references.map(row => Date.parse(row.incidentAt))) + 1;
  if (end > now.getTime()) throw mismatch();
  const proofs = await accounting.rentalHandovers(tx, actor.tenantId, line.target.kind, [line.target.id],
    { startAt: new Date(start - 1).toISOString(), endAt: new Date(end).toISOString(), asOf: now.toISOString() });
  const workIds = [...new Set(references.map(row => row.deduction.sourceId))];
  const costs = await tx.$queryRaw<Array<{ id: string; revision: number; body: unknown }>>(sql`SELECT id,revision,body
    FROM rental_work_order_costs WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(workIds)}::jsonb))`);
  const byCost = new Map(costs.map(row => {
    const cost = WorkCostRecord.safeParse(row.body).data;
    if (!cost || cost.status !== "confirmed" || cost.id !== row.id || cost.revision !== row.revision
      || cost.tenantId !== actor.tenantId || cost.workspaceId !== actor.workspaceId) throw mismatch();
    return [row.id, cost] as const;
  }));
  const beneficiaryIds = [...new Set(costs.flatMap(row => {
    const cost = byCost.get(row.id)!;
    return cost.fields.distribution?.targets.map(target => target.workOrderId) ?? [cost.id];
  }))];
  const works = await tx.$queryRaw<Array<{ id: string; orderId: string | null; inspectionId: string | null; assetId: string | null; quantity: number }>>(sql`
    SELECT id,"orderId","inspectionId","assetId",quantity FROM rental_work_orders
    WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}
      AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(beneficiaryIds)}::jsonb))`);
  const byWork = new Map(works.map(row => [row.id, row]));
  const expenseLimits = new Map(facts.costs.filter(row => row.kind === "work_order" && row.classification === "expense")
    .map(row => [row.id, row.amount]));
  for (const reference of references) {
    const book = books.get(reference.orderId)!, item = partnerClaimItem(book, reference);
    const cost = byCost.get(reference.deduction.sourceId);
    const beneficiary = cost?.fields.distribution?.targets.find(target => line.target.kind === "asset" && target.assetId === line.target.id);
    const work = cost && byWork.get(cost.fields.distribution ? beneficiary?.workOrderId ?? "" : cost.id);
    const original = partnerClaimCurrentDeduction(history, bill.month, line, reference);
    if (!original || !item || !partnerClaimTerms(record, history, receipt, reference) || book.view.currency !== bill.currency
      || !partnerClaimHolding(proofs.get(line.target.id), reference.orderId, item, reference)
      || !cost || String(cost.revision) !== original.revision || cost.fields.currency !== bill.currency
      || !work || work.orderId !== reference.orderId || work.inspectionId !== reference.source.inspectionId
      || work.assetId !== item.assetId || reference.quantity > work.quantity
      || !facts.entries.some(row => row.source === "work_order" && row.sourceId === original.sourceId && row.key === original.key
        && row.revision === original.revision && row.month === bill.month && row.amount === original.amount)) throw mismatch();
  }
  const shared = await readPartnerClaimUsage(tx, actor, [{ record, history }], workIds, references.map(row => row.orderId));
  if (shared.restricted) throw new ConflictException("同源合作责任仍有当前不可核的协议，请先核对原范围");
  const usage = partnerClaimUsage(shared.entries, { agreementId: record.id, lineId: line.id, references });
  for (const reference of references) {
    const costKey = partnerClaimCostKey(line.target, reference.deduction.sourceId);
    const periodKey = partnerClaimPeriodKey(line.target, bill.month, reference.deduction);
    const limit = expenseLimits.get(reference.deduction.sourceId);
    const original = partnerClaimDeduction(line, reference)!;
    if (limit === undefined) throw mismatch();
    const currencies = usage.costCurrencies.get(costKey);
    if (usage.invalidCosts.has(costKey) || !currencies || currencies.size !== 1 || !currencies.has(bill.currency)) throw mismatch();
    if ((usage.allocatedCosts.get(costKey) ?? 0) > limit || (usage.deductedCosts.get(costKey) ?? 0) > limit
      || (usage.allocatedPeriods.get(periodKey) ?? 0) > original.amount || (usage.deductedPeriods.get(periodKey) ?? 0) > original.amount)
      throw new ConflictException("同一原工单的月份或总费用份额已被占用，请沿原结算行更正或清除引用");
    if (usage.losses.get(partnerOriginalLossKey(reference))! > partnerClaimItem(books.get(reference.orderId)!, reference)!.assessed!)
      throw new ConflictException("同一原损失的合作责任合计不能超过已核损失");
  }
  actor.current();
}
