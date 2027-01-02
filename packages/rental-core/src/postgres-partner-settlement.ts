/** 只从 ALC 原分摊和已核实物取数。结算确认追加本次差额，不重算客户账、已付凭证或前次确认。 */
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { RentalRuleConfig } from "./contracts";
import { categoryAdoptionRuleStructureErrors } from "./category-adoption-rule-structure";
import { effectiveTaxRule, inclusiveTaxAmount } from "./rule-defaults";
import type { RentalAssetAccountingRepository } from "./postgres-asset-accounting";
import type { accountingSources, AccountingWorkBasis } from "./postgres-asset-accounting-sources";
import { accountingGapCodes } from "./asset-accounting-gaps";
import { assetMonth } from "./asset-accounting-ledger";
import { addAccountingMonths, periodInstant } from "./asset-depreciation";
import { businessDayIndex, isValidTimeZone } from "./business-day";
import { partnerCashReference, partnerLineAmounts, partnerSourceAmounts } from "./partner-settlement-amounts";
import { assertAssetPaymentReferenceAvailable } from "./postgres-asset-exit-storage";
import { requestFingerprint } from "./postgres-idempotency";
import { rentCashTargetKey } from "./rent-cash-reconciliation";
import { sumMoney } from "./money";
import { partnerPaymentAllocations, partnerPaymentPosition, paymentState } from "./partner-payments";
import type { PartnerHandover, PartnerInput, PartnerPreview, PartnerReceipt, PartnerSettlementLine } from "./partner-assets";
import { invalidPartner, partnerConflict, partnerReturnLocation, type partnerHistory, type PartnerActor, type PartnerRecord } from "./postgres-partner-storage";
import { partnerClaimBooks, verifyPartnerClaimReferences } from "./postgres-insurance-claim-partner-references";
import { partnerClaimResolutions } from "./partner-claim-reference";

type Facts = Awaited<ReturnType<typeof accountingSources>>;
type Sources = PartnerSettlementLine["sources"];
type RentSource = NonNullable<Sources[number]["rent"]>;
type RentReduction = NonNullable<RentSource["reduction"]>;
type OrderTax = { id: string; quoteId: string; rate: number; quoted: number; adjusted: number; quotedTax: number; adjustedTax: number };
type FixedHandover = Pick<PartnerHandover, "exitId" | "exitRevision" | "quantity" | "handedOverAt" | "type" | "recordedAt" | "awaitingAcknowledgement">;
type SettlementInput = PartnerInput<"reconcile" | "submit" | "dispute" | "resolve" | "confirm" | "pay" | "reverse_payment">;
type History = Awaited<ReturnType<typeof partnerHistory>>;
type Period = { zone: string; month: string; start: number; end: number; observedAt: string;
  confirmed: History["confirmed"]; signatures: Map<string, { recordedAt: string; revision: number }>;
  accepted: History["accepted"]; breaks: Array<{ start: number; end: number }>; versions: History["versions"];
  termination?: Pick<History["timeline"][number], "recordedAt" | "revision">; terminatedAt: number };
const day = (time: number, zone: string) => businessDayIndex(new Date(time).toISOString(), zone);
const targetKey = ({ target }: Pick<PartnerReceipt, "target">) => JSON.stringify([target.kind, target.id]);

/** 续签只延长有效期，过期后的空档没有授权原件。已有期间沿当时的有效区间复核。 */
function agreementBreaks(versions: History["versions"]) {
  const breaks: Period["breaks"] = [];
  for (let index = 1; index < versions.length; index++) {
    const start = Date.parse(versions[index - 1].terms.endAt), end = Date.parse(versions[index].recordedAt);
    if (start < end) breaks.push({ start, end });
  }
  return breaks;
}
const uncovered = (period: Period, from: number, until: number) =>
  period.breaks.some(gap => from < gap.end && gap.start < until);

/** 同一次读到的条款、签收和终止修订同时供对账与经营待核使用。 */
function settlementPeriods(history: History, zone: string, now: Date) {
  const signatures = new Map(history.timeline.flatMap(({ input, recordedAt, revision }) =>
    input.action === "return" ? [[input.exitId, { recordedAt, revision }] as const] : []));
  const termination = history.timeline.find(row => row.action === "terminate");
  const terminatedAt = history.terminatedAt ? Date.parse(history.terminatedAt) : Infinity;
  const breaks = agreementBreaks(history.versions);
  return (month: string): Period => {
    const start = Date.parse(periodInstant(month, zone));
    const end = Math.min(now.getTime() + 1, Date.parse(periodInstant(addAccountingMonths(month, 1), zone)));
    if (!(start < end)) throw new ConflictException("结算月份尚未开始");
    return { zone, month, start, end, observedAt: now.toISOString(), accepted: history.accepted,
      confirmed: history.confirmed, signatures, versions: history.versions, breaks, termination, terminatedAt };
  };
}

/** 协议明确按实际占有的营业日计费。提前交回只按各原交接的数量减免，半开区间在零点结束不多计一天。 */
function fixedCost(record: PartnerRecord, receipt: PartnerReceipt, period: Period, sources: Sources, gaps: Set<string>,
  handovers: readonly FixedHandover[]) {
  const { fee } = record.terms;
  if (fee.mode !== "fixed") throw invalidPartner();
  const from = Math.max(Date.parse(record.startAt), Date.parse(receipt.receivedAt), period.start);
  const agreedUntil = Math.min(Date.parse(record.endAt), period.end);
  const until = Math.min(agreedUntil, period.terminatedAt);
  const prior = period.confirmed.get(receipt.id)?.byMonth.get(period.month);
  if (from >= until && !prior) return;
  const charge = (quantity: number, returned?: FixedHandover) => {
    const end = returned ? Math.min(until, Date.parse(returned.handedOverAt)) : until;
    // 早退减免沿签收。没有约定早退减免时，双方正式终止仍会结束计费。
    const signature = returned && period.signatures.get(returned.exitId);
    const termination = !returned && until < agreedUntil ? period.termination : undefined;
    const release = signature ?? termination;
    if (!quantity || from >= end && !(prior && release && release.revision > prior.firstConfirmedRevision)) return;
    if (!receipt.acceptedAt) gaps.add("inspection_pending");
    if (from < end && uncovered(period, from, end)) { gaps.add("basis_missing"); return; }
    // 沿用可覆盖本段的原条款修订。延长后月期限不会把已核月份变成新的固定费来源。
    const key = returned?.exitId ?? receipt.id;
    const previous = prior?.sources.find(row => row.kind === "fixed" && row.key === key);
    const covers = (version: History["versions"][number]) => Date.parse(version.terms.endAt) >= end;
    const version = period.versions.find(row => String(row.revision) === previous?.revision && covers(row))
      ?? period.versions.find(covers);
    if (!version) throw invalidPartner();
    const days = from >= end ? 0 : day(end - 1, period.zone) - day(from, period.zone) + 1;
    const cents = Math.round(fee.dailyUnitFee * 100) * quantity * days;
    if (!Number.isSafeInteger(cents) || days < 0) throw new ConflictException("租入期间或日费金额超出可核范围");
    sources.push({ kind: "fixed", sourceId: receipt.id, key,
      revision: String(version.revision), amount: cents / 100, occurredAt: new Date(from).toISOString(),
      recordedAt: release?.recordedAt ?? returned?.recordedAt ?? receipt.recordedAt,
      fixed: { quantity, days, dailyUnitFee: fee.dailyUnitFee, exitId: returned?.exitId ?? null, exitRevision: returned?.exitRevision ?? null,
        ...(termination && { terminationRevision: termination.revision }) } });
  };
  let units = receipt.quantity;
  if (fee.earlyReturnRelief) for (const returned of handovers) {
    if (Date.parse(returned.handedOverAt) >= agreedUntil) continue;
    // 其他授权处置没有供应方签退。只按正式终止依据结束这部分租入，缺依据时保留待核。
    if (returned.type !== "return_to_owner") {
      if (!period.termination) gaps.add("basis_missing");
      continue;
    }
    if (returned.awaitingAcknowledgement) {
      gaps.add("handover_pending");
      continue;
    }
    units -= returned.quantity;
    charge(returned.quantity, returned);
  }
  charge(units);
}

/** 固定费没有下游收款触发器。未对账的连续月份只留一个缺口，已确认月沿原签收重核，不提前记费用。 */
export function pendingFixedCosts(record: PartnerRecord, history: History, zone: string, cutoff: number) {
  const { fee } = record.terms;
  if (fee.mode !== "fixed") return;
  const period = settlementPeriods(history, zone, new Date(cutoff));
  const terminatedAt = history.terminatedAt ? Date.parse(history.terminatedAt) : Infinity;
  return (receipt: PartnerReceipt, facts: Facts) => {
    const gaps: { month: string; throughMonth: string; recordedAt: string }[] = [];
    const start = Math.max(Date.parse(record.startAt), Date.parse(receipt.receivedAt));
    let end = Math.min(cutoff + 1, Date.parse(record.endAt), terminatedAt);
    const signed = new Map(receipt.returns.map(row => [row.exitId, row]));
    const exits = facts.handovers.map(row => {
      const original = signed.get(row.exitId);
      if (original && (row.type !== "return_to_owner" || row.revision !== original.exitRevision
        || row.quantity !== original.quantity || Date.parse(row.handedOverAt) !== Date.parse(original.handedOverAt))) throw invalidPartner();
      signed.delete(row.exitId);
      return { ...row, exitRevision: row.revision, awaitingAcknowledgement: row.type === "return_to_owner" && !original };
    });
    if (signed.size) throw invalidPartner();
    const lastExit = exits.at(-1);
    if (fee.earlyReturnRelief && lastExit?.remainingQuantity === 0
      && exits.every(row => row.type === "return_to_owner" && !row.awaitingAcknowledgement))
      end = Math.min(end, Date.parse(lastExit.handedOverAt));
    const first = assetMonth(new Date(start).toISOString(), zone);
    const last = start < end ? assetMonth(new Date(end - 1).toISOString(), zone) : null;
    let next = first;
    const missingThrough = (throughMonth: string) => {
      if (next <= throughMonth) gaps.push({ month: next, throughMonth, recordedAt: receipt.recordedAt });
    };
    const confirmed = history.confirmed.get(receipt.id)?.byMonth;
    for (const [month, line] of [...(confirmed ?? [])].sort(([a], [b]) => a.localeCompare(b))) {
      if (last && next < month && next <= last) missingThrough(month > last ? last : addAccountingMonths(month, -1));
      next = addAccountingMonths(month, 1);
      const previous = line.sources.filter(row => row.kind === "fixed");
      const current: Sources = [], issues = new Set<string>();
      fixedCost(record, receipt, period(month), current, issues, exits);
      current.sort((a, b) => a.key.localeCompare(b.key));
      if (issues.size || !sameSources(current, previous)) {
        const recordedAt = current.reduce((latest, source) => source.recordedAt > latest ? source.recordedAt : latest, receipt.recordedAt);
        gaps.push({ month, throughMonth: month, recordedAt });
      }
    }
    if (last) missingThrough(last);
    return gaps;
  };
}

/** 报价和订单的原税率、税额及冻结规则必须相符。只有完整原规则整组缺省税项时才沿用计价域的缺省口径。 */
async function orderTaxes(tx: RentalCoreFactTransaction, actor: PartnerActor, ids: Set<string>, currency: string) {
  const verified = new Map<string, OrderTax>();
  if (!ids.size) return verified;
  const rows = await tx.$queryRaw<{ orders: OrderTax[]; rule: RentalRuleConfig }[]>(sql`
    SELECT q."ruleSnapshot" AS rule, jsonb_agg(jsonb_build_object(
      'id',o.id,'quoteId',q.id,'rate',q."taxRate",'quoted',q."payableAmount",'adjusted',o."finalPayableAmount",
      'quotedTax',q."taxAmount",'adjustedTax',o."taxAmount")) AS orders FROM rental_orders o JOIN rental_quotes q
    ON q."tenantId"=o."tenantId" AND q."workspaceId"=o."workspaceId" AND q.id=o."quoteId"
    WHERE o."tenantId"=${actor.tenantId} AND o."workspaceId"=${actor.workspaceId}
      AND o.id IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify([...ids])} AS JSONB)))
      AND o.currency=${currency} AND q.currency=o.currency AND o."taxRate"=q."taxRate" AND o."payableAmount"=q."payableAmount"
      AND NOT o."legacyDepositUnverified" AND NOT q."legacyDepositUnverified"
      AND o."ruleVersion"=q."ruleVersion" AND btrim(q."ruleVersion")<>''
      AND o."ruleSnapshot"=q."ruleSnapshot" AND jsonb_typeof(q."ruleSnapshot")='object'
    GROUP BY q."ruleSnapshot"`);
  for (const { rule, orders } of rows) {
    if (rule.tax === null || rule.tax === undefined && categoryAdoptionRuleStructureErrors(rule).length) continue;
    const tax = effectiveTaxRule(rule);
    if (tax.inclusive !== true || !Number.isFinite(tax.rate) || tax.rate < 0 || tax.rate > 1) continue;
    for (const original of orders) {
      if (original.rate !== tax.rate || original.quotedTax !== inclusiveTaxAmount(original.quoted, tax.rate)
        || original.adjustedTax !== inclusiveTaxAmount(original.adjusted, tax.rate)) continue;
      verified.set(original.id, original);
    }
  }
  return verified;
}

/** 价内税属于整张原报价或整笔核减。多目标、分笔到账或部分实退没有独立税额时保留待核。 */
function wholeRentTax(tax: OrderTax, facts: Facts, service: Facts["rentPeriods"][number], row: Facts["entries"][number],
  reduction: RentReduction | null | undefined): RentSource["tax"] {
  const original = facts.soleRentQuotes.get(row.sourceId);
  if (!original || original.quoteId !== tax.quoteId || service.feeAmount !== tax.quoted
    || service.attributedAmount !== tax.quoted || tax.adjusted < 0 || tax.adjusted > tax.quoted) return;
  const { quoteId, rate } = tax;
  // ALC 已逐笔匹配原核销与冲销。同一笔的两端用相同未税基数，不占客户退款的核减额度。
  const receipt = (row.metric === "received" || row.metric === "voided") && row.amount === original.receiptAmount;
  if (receipt && row.amount === tax.quoted)
    return { quoteId, rate, basis: "quote", includedTax: tax.quotedTax };
  if (!reduction || reduction.amount !== sumMoney([tax.adjusted, -tax.quoted])) return;
  if (receipt && row.amount === tax.adjusted && !original.refunded)
    return { quoteId, rate, basis: "adjusted", includedTax: tax.adjustedTax };
  if (row.metric === "refunded" && row.amount === -reduction.amount && original.refunded === row.amount
    && original.receiptAmount === tax.quoted)
    return { quoteId, rate, basis: "reduction", includedTax: sumMoney([tax.quotedTax, -tax.adjustedTax]) };
}

function cashReference(row: { sourceId: string; key: string }) {
  const ref = partnerCashReference(row);
  if (!ref) throw invalidPartner();
  return ref;
}

/** 人工归属撤销会从 ALC 有效分配中消失。只在原接收、原费用行和原分配都能勾回时释放该笔已确认份额。 */
function withdrawnShare(facts: Facts, periods: ReturnType<typeof serviceScope>["periods"], source: Sources[number], cutoff: number) {
  const { rent, sourceId, key } = source;
  const proof = facts.rentWithdrawals.get(sourceId)?.get(key);
  if (!proof || !rent || rent.tax || proof.metric !== source.kind || !(Date.parse(proof.recordedAt) <= cutoff)) return;
  const { line, cashEventId } = cashReference(source);
  const service = periods.get(line);
  const originalAmount = rent.withdrawal?.originalAmount ?? source.amount;
  const originalRecordedAt = rent.withdrawal?.originalRecordedAt ?? source.recordedAt;
  if (!service?.slices.length || service.orderLineId !== rent.orderLineId || service.quoteLine !== rent.quoteLine
    || service.confirmedAt !== rent.confirmedAt || service.feeAmount !== rent.feeAmount || service.attributedAmount !== rent.attributedAmount
    || cashEventId !== rent.cashEventId || Date.parse(proof.occurredAt) !== Date.parse(source.occurredAt)
    || Date.parse(proof.allocatedAt) !== Date.parse(source.revision) || !(originalAmount > 0 && originalAmount <= proof.amount)
    || !(Date.parse(originalRecordedAt) <= Date.parse(proof.recordedAt))) return;
  const withdrawal = { id: proof.id, allocationId: proof.allocationId, originalAmount, originalRecordedAt };
  return { ...source, amount: 0, recordedAt: proof.recordedAt, rent: { ...rent, withdrawal } };
}

/** 原收款按单、费用行和分配核回，核减只合并同一原件的服务月切片。两种依据分别跨月沿用。 */
function rentOrigins(facts: Facts, cutoff: number) {
  const reductions = new Map<string, RentReduction | null>();
  const payments = new Map<string, Facts["entries"][number]>();
  const received = new Set<string>();
  for (const row of facts.entries) {
    if (row.source !== "order" || !(Date.parse(row.recordedAt) <= cutoff)) continue;
    if (row.metric === "received" && Date.parse(row.occurredAt) <= cutoff) {
      const key = JSON.stringify([row.sourceId, row.key]);
      const ref = cashReference(row);
      if (ref.reversalId || payments.has(key)) throw invalidPartner();
      payments.set(key, row);
      received.add(ref.line);
      continue;
    }
    if (row.metric !== "rent" || row.amount >= 0) continue;
    const { sourceId, key, revision, recordedAt } = row;
    const [kind, , quoteLine] = JSON.parse(key) as [string, string, number];
    const line = JSON.stringify([sourceId, kind === "reduction" ? rentCashTargetKey({ quoteLine }) : key]);
    const prior = reductions.get(line);
    if (prior === null || prior && (prior.key !== key || prior.revision !== revision || prior.recordedAt !== recordedAt)) {
      reductions.set(line, null);
      continue;
    }
    reductions.set(line, { key, revision, recordedAt, amount: sumMoney([prior?.amount ?? 0, row.amount]) });
  }
  function reversalFor(row: Facts["entries"][number], ref: ReturnType<typeof cashReference>): RentSource["reversal"] {
    if (!ref.reversalId || row.metric !== "voided") return;
    const original = payments.get(JSON.stringify([row.sourceId, ref.originalKey]));
    if (!original || original.amount !== row.amount || original.revision !== row.revision || original.recordedAt !== row.revision
      || !(Date.parse(original.occurredAt) <= Date.parse(row.occurredAt) && Date.parse(original.recordedAt) <= Date.parse(row.recordedAt)
        && Date.parse(row.occurredAt) <= Date.parse(row.recordedAt) && Date.parse(row.recordedAt) <= cutoff)) return;
    return { id: ref.reversalId, originalKey: original.key, originalOccurredAt: original.occurredAt, originalRecordedAt: original.recordedAt };
  }
  return { received, reductions, reversalFor };
}

/** 归属只沿原服务交集。先收后用、退场后到账和跨期退款仍按各自真实资金发生月核对。 */
function serviceScope(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts | undefined, terminatedAt: number) {
  const start = Math.max(Date.parse(receipt.receivedAt), Date.parse(record.startAt));
  const end = Math.min(Date.parse(record.endAt), terminatedAt, facts?.exitedAt ? Date.parse(facts.exitedAt) : Infinity);
  const periods = new Map(facts?.rentPeriods.map(row => [JSON.stringify([row.orderId, row.key]), row]));
  const outside = (line: string) => {
    const slices = periods.get(line)?.slices;
    return !!slices?.length && slices.every(slice => Date.parse(slice.endAt) <= start || Date.parse(slice.startAt) >= end);
  };
  return { start, end, periods, outside };
}

function workExpenses(facts: AccountingWorkBasis | undefined, start: number, end: number) {
  // 同一原工单的资本化与费用共用确认修订。全额转资本化后，仍可由它定位撤销扣项的登记月。
  const costs = new Map<string, Facts["costs"][number]>();
  for (const cost of facts?.costs ?? []) {
    if (cost.kind !== "work_order") continue;
    if (cost.classification === "expense" || !costs.has(cost.id)) costs.set(cost.id, cost);
  }
  function applicable(row: Facts["entries"][number]) {
    const cost = costs.get(row.sourceId);
    if (cost?.classification !== "expense" || String(cost.revision) !== row.revision) throw invalidPartner();
    const from = Date.parse(cost.serviceFrom), until = Date.parse(cost.serviceTo);
    // 旧工单在接收时刻截止不参与扣款。恰在接收时刻发生的一次性工单仍保留。
    if (until < start || until === start && from < until || from >= end) return null;
    return cost;
  }
  return { costs, applicable };
}

/** 后到的收退、核销冲回和允许扣除的工单更正只提示复核。仅与同一接收最后确认的月度来源比较。 */
export function pendingPartnerSources(record: PartnerRecord, receipt: PartnerReceipt, facts: Facts, cutoff: number,
  confirmed: ReadonlyMap<string, PartnerSettlementLine> | undefined, terminatedAt: number) {
  const pending = new Map<string, string | null>();
  const { fee } = record.terms;
  if (fee.mode === "fixed" && fee.deduction === "none" || Date.parse(receipt.recordedAt) > cutoff) return pending;
  const { outside, start, end, periods } = serviceScope(record, receipt, facts, terminatedAt);
  const expenses = fee.deduction !== "none" ? workExpenses(facts, start, end) : undefined;
  const origins = fee.mode === "share" ? rentOrigins(facts, cutoff) : undefined;
  const original = new Map<string, { month: string; source: Sources[number] }>();
  for (const [month, line] of confirmed ?? []) {
    for (const source of line.sources) {
      if (source.kind === "fixed") continue;
      const key = JSON.stringify([month, source.kind, source.sourceId, source.key]);
      if (original.has(key)) throw invalidPartner();
      original.set(key, { month, source });
    }
  }
  for (const row of facts.entries) {
    if (Date.parse(row.recordedAt) > cutoff || Date.parse(row.occurredAt) > cutoff) continue;
    let reduction: RentReduction | null | undefined;
    let reversal: RentSource["reversal"];
    if (row.source === "order" && origins && ["received", "refunded", "voided"].includes(row.metric)) {
      const ref = cashReference(row);
      if (outside(ref.line)) continue;
      reduction = origins.reductions.get(ref.line);
      if (row.metric === "voided") {
        reversal = origins.reversalFor(row, ref);
        if (!reversal) pending.set(row.month, null);
      }
    } else if (row.source !== "work_order" || row.metric !== "expense" || !expenses?.applicable(row)) continue;
    const key = JSON.stringify([row.month, row.source === "work_order" ? row.source : row.metric, row.sourceId, row.key]);
    const before = original.get(key)?.source;
    original.delete(key);
    if (row.metric !== "refunded" && !before?.rent?.reduction) reduction = undefined;
    const tax = row.source === "work_order" ? facts.workExpenseTax.get(row.sourceId) : undefined;
    const sameDeduction = row.source !== "work_order" || tax != null && (before?.workIncludedTax === tax
      || before?.workIncludedTax === undefined && (tax === 0 || fee.deduction !== "basis"));
    if (before && sameSource(before, row) && sameDeduction
      && (!before.rent?.tax || facts.soleRentQuotes.get(row.sourceId)?.quoteId === before.rent.tax.quoteId)
      && (!before.rent?.reversal || isDeepStrictEqual(before.rent.reversal, reversal))
      && (!before.rent?.reduction || isDeepStrictEqual(before.rent.reduction, reduction))) continue;
    const registered = Math.max(Date.parse(receipt.recordedAt), Date.parse(row.recordedAt),
      reduction ? Date.parse(reduction.recordedAt) : -Infinity);
    const prior = pending.get(row.month);
    if (prior === undefined || prior !== null && Date.parse(prior) < registered) pending.set(row.month, new Date(registered).toISOString());
  }
  // 更正移走旧月份的扣项时，原月仍待调整。无法证明撤回时间的原款不补造冲销。
  for (const { month, source } of original.values()) {
    const withdrawn = source.rent && withdrawnShare(facts, periods, source, cutoff);
    if (withdrawn && isDeepStrictEqual(source, withdrawn)) continue;
    const changed = source.kind === "work_order" ? expenses?.costs.get(source.sourceId) : undefined;
    const recordedAt = withdrawn?.recordedAt ?? (changed && changed.revision > Number(source.revision) ? changed.recordedAt : null);
    if (!recordedAt || !(Date.parse(recordedAt) <= cutoff)) {
      pending.set(month, null);
      continue;
    }
    const prior = pending.get(month);
    if (prior === undefined || prior !== null && Date.parse(prior) < Date.parse(recordedAt)) pending.set(month, recordedAt);
  }
  return pending;
}

/** 成本修订可能改变服务月份。先释放先前多扣的月份，其他月份才能用同一目标的剩余份额。 */
function deductedWork(period: Period, receiptId: string) {
  const used = new Map<string, { current: number; other: number }>();
  for (const [month, line] of period.confirmed.get(receiptId)?.byMonth ?? []) {
    for (const row of line.sources) {
      if (row.kind !== "work_order") continue;
      const amounts = used.get(row.sourceId) ?? { current: 0, other: 0 };
      if (month === period.month) amounts.current = row.amount;
      else amounts.other = sumMoney([amounts.other, row.amount]);
      used.set(row.sourceId, amounts);
    }
  }
  return used;
}

/** 原费用与实际退款各有自己的时点。单件或批次已在 ALC 分好，按原单及费用行核累计，
 * 同一行的核减不能在下个月再次全额使用。原核销冲回沿原核销，不占用退款依据。 */
function rentEvidence(facts: Facts, period: Period, receiptId: string) {
  const refundUsage = new Map<string, number>();
  const cutoff = Date.parse(period.observedAt);
  const refunds = new Map<string, { line: string; actual: number; confirmed: number }>();
  const reserve = (month: string, source: Pick<Sources[number], "sourceId" | "key" | "amount">, kind: "actual" | "confirmed") => {
    const { line, cashEventId } = cashReference(source);
    // 同月同费用行可能换过退款凭证。只有同一原实退的分配和已确认份额能合并占用。
    const key = JSON.stringify([month, line, cashEventId]);
    const row = refunds.get(key) ?? { line, actual: 0, confirmed: 0 };
    row[kind] = sumMoney([row[kind], source.amount]);
    refunds.set(key, row);
  };
  for (const row of facts.entries) {
    if (row.source === "order" && row.metric === "refunded" && Date.parse(row.recordedAt) <= cutoff
      && Date.parse(row.occurredAt) < period.end) reserve(row.month, row, "actual");
  }
  // 补办早月时保留后月已用的核减。其他月份改归属后，原结算未更正前不得重复占用这份额度。
  // 本月用新原件替换上版，各月仍在原账的同笔退款只占一次。
  for (const [month, line] of period.confirmed.get(receiptId)?.byMonth ?? []) {
    if (month === period.month) continue;
    for (const row of line.sources) if (row.kind === "refunded") reserve(month, row, "confirmed");
  }
  for (const { line, actual, confirmed } of refunds.values())
    refundUsage.set(line, sumMoney([refundUsage.get(line) ?? 0, Math.max(actual, confirmed)]));
  return { ...rentOrigins(facts, cutoff), refundUsage };
}

function settlementLine(record: PartnerRecord, receipt: PartnerReceipt, basis: Facts | AccountingWorkBasis | undefined, period: Period,
  taxes: ReadonlyMap<string, OrderTax>, handovers: readonly PartnerHandover[]): PartnerSettlementLine {
  const { fee } = record.terms;
  const { start, end, month, observedAt } = period;
  const sources: Sources = [], gaps = new Set<string>();
  const facts = basis && "rentPeriods" in basis ? basis : undefined;
  if (fee.mode === "share" && !facts || fee.deduction !== "none" && !basis) throw invalidPartner();
  if (basis && (basis.currency !== record.terms.currency || basis.owner !== "external" || basis.quantity !== receipt.quantity
    || basis.itemGroupId !== record.itemGroupId || basis.restructuredAt
    || !partnerReturnLocation(record.terms, basis.locationId))) gaps.add("source_changed");
  const lastExit = handovers.find(row => row.remainingQuantity === 0);
  const serviceEnd = lastExit ? Math.min(period.terminatedAt, Date.parse(lastExit.handedOverAt)) : period.terminatedAt;
  const { start: lifetimeStart, end: lifetimeEnd, periods, outside } = serviceScope(record, receipt, facts, serviceEnd);
  for (const code of facts ? accountingGapCodes(facts, start, end, observedAt) : []) {
    // 分成只消费已核租金。资产侧另列的损失费继续保留原经营缺口。
    if (code === "fee_unlinked" && facts?.rentFeeLinkageComplete === true) continue;
    if (code.startsWith("cash_") || ["line_unconfirmed", "period_unverified", "original_conflict",
      "original_missing", "fee_unlinked", "lot_order_unlinked", "lot_history_pending"].includes(code)) gaps.add(code);
  }
  // 工单只在上游实物占有期内产生可扣项。客户先付或晚退仍按原收退月核对。
  if (fee.deduction !== "none" && basis && start < lifetimeEnd && end > lifetimeStart) {
    for (const code of accountingGapCodes(basis, Math.max(start, lifetimeStart), Math.min(end, lifetimeEnd), observedAt))
      if (code === "work_cost_pending" || code === "lot_work_unlinked") gaps.add(code);
  }
  if (fee.mode === "fixed") fixedCost(record, receipt, period, sources, gaps, handovers);
  const expenses = fee.deduction !== "none" ? workExpenses(basis, lifetimeStart, lifetimeEnd) : undefined;
  const deducted = expenses && deductedWork(period, receipt.id);
  const evidence = fee.mode === "share" && facts ? rentEvidence(facts, period, receipt.id) : null;
  const positiveRent = new Set<string>();
  for (const row of basis?.entries ?? []) {
    if (row.month !== month || Date.parse(row.occurredAt) >= end) continue;
    const { sourceId, key, revision, amount, occurredAt, recordedAt } = row;
    if (row.source === "work_order" && row.metric === "expense" && expenses) {
      const cost = expenses.applicable(row);
      if (!cost) continue;
      const from = Date.parse(cost.serviceFrom), until = Date.parse(cost.serviceTo);
      const prior = deducted?.get(sourceId);
      if (!(lifetimeStart <= from && from <= until && until <= lifetimeEnd && Date.parse(recordedAt) <= Date.parse(observedAt))
        || uncovered(period, from, Math.max(from + 1, until))
        || prior && amount >= prior.current && sumMoney([prior.other, amount]) > cost.amount) gaps.add("deduction_period_unverified");
      const workIncludedTax = basis?.workExpenseTax.get(sourceId) ?? null;
      if (workIncludedTax === null) gaps.add("deduction_tax_unverified");
      sources.push({ kind: "work_order", sourceId, key, revision, amount, occurredAt, recordedAt,
        ...(workIncludedTax !== null && { workIncludedTax }) });
    }
    if (!evidence || row.source !== "order") continue;
    if (row.metric === "rent" && row.amount > 0) {
      const original = JSON.stringify([sourceId, key]);
      if (!outside(original)) positiveRent.add(original);
    }
    if (row.metric !== "received" && row.metric !== "refunded" && row.metric !== "voided") continue;
    const ref = cashReference(row);
    const { line: original, cashEventId } = ref;
    const service = periods.get(original);
    const accepted = period.accepted.get(receipt.id);
    if (!service?.slices.length || accepted === undefined || !(Date.parse(service.from) < Date.parse(service.until))) {
      gaps.add("rent_period_unverified");
      continue;
    }
    // 原行可能由多件接力。不能用整行租期代替每件的起止，更不能用本次收退款日判断是否已经交回。
    if (outside(original)) continue;
    if (service.slices.some(slice => {
      const from = Date.parse(slice.startAt), until = Date.parse(slice.endAt);
      return !(Math.max(lifetimeStart, accepted, Date.parse(service.from)) <= from && from < until
        && until <= Math.min(lifetimeEnd, Date.parse(service.until))) || uncovered(period, from, until);
    })) gaps.add("rent_period_unverified");
    if (!(Date.parse(recordedAt) <= Date.parse(observedAt))) gaps.add("cash_unverified");
    const reversal = evidence.reversalFor(row, ref);
    if (row.metric === "voided" && !reversal) gaps.add("cash_unverified");
    const orderTax = taxes.get(sourceId);
    const deduction = evidence.reductions.get(original);
    const tax = orderTax?.rate && facts ? wholeRentTax(orderTax, facts, service, row, deduction) : undefined;
    if (orderTax?.rate !== 0 && !tax) gaps.add("tax_unassigned");
    const reduction = row.metric === "refunded" || tax?.basis === "adjusted" ? deduction : undefined;
    if (row.metric === "refunded") {
      const used = evidence.refundUsage.get(original);
      if (!reduction || used === undefined || used > -reduction.amount) gaps.add("cash_unverified");
    }
    const { orderLineId, quoteLine, feeAmount, attributedAmount, confirmedAt } = service;
    sources.push({ kind: row.metric, sourceId, key, revision, amount, occurredAt, recordedAt,
      rent: { orderLineId, quoteLine, feeAmount, attributedAmount, confirmedAt, cashEventId,
        ...(tax && { tax }), ...(reduction && { reduction }), ...(reversal && { reversal }) } });
  }
  const history = period.confirmed.get(receipt.id);
  const previous = history?.byMonth.get(month);
  if (facts && evidence && previous) {
    const current = new Set(sources.map(row => JSON.stringify([row.kind, row.sourceId, row.key])));
    for (const row of previous.sources) {
      if (row.kind === "work_order" || current.has(JSON.stringify([row.kind, row.sourceId, row.key]))) continue;
      const withdrawn = withdrawnShare(facts, periods, row, Date.parse(observedAt));
      if (withdrawn) sources.push(withdrawn);
      else gaps.add("cash_unverified");
    }
  }
  sources.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind));
  const totals = partnerSourceAmounts(fee, sources);
  if (!totals) throw invalidPartner();
  // 已核预收、晚到账都只在资金发生月参与一次分成。跨月服务行不能再把同一原款标成缺失。
  if (evidence && totals.base === null && [...positiveRent].some(key => !evidence.received.has(key))) gaps.add("cash_unverified");
  const base = gaps.size ? null : totals.base;
  const deductionPending = gaps.has("work_cost_pending") || gaps.has("lot_work_unlinked")
    || gaps.has("deduction_period_unverified") || gaps.has("deduction_tax_unverified");
  const deductions = deductionPending ? null : totals.deductions;
  const amounts = partnerLineAmounts(fee, history, month, base, deductions);
  if (amounts.payable === null && (history?.byMonth.has(month) || totals.base === null && sources.length)) gaps.add("basis_missing");
  return { receiptId: receipt.id, target: receipt.target, quantity: receipt.quantity, sources, base, deductions,
    ...amounts, gaps: [...gaps].sort() };
}

/** 当期可核事实与历史付款按原件读权逐次复验。只拿原单分摊，不消费含合作扣项的经营贡献。 */
export async function partnerBases<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, at: Date) {
  if (!actor.seeSettlement) throw new ForbiddenException("合作对账需财务读取权限");
  const all = new Map<string, Facts | AccountingWorkBasis>();
  // 纯日租费只用已核的原接收、实际交接和营业日。没有下游订单甚至没有下游成交权限也能对账。
  if (record.terms.fee.mode === "fixed" && record.terms.fee.deduction === "none") {
    const settings = await tx.$queryRaw<{ zone: string }[]>(sql`SELECT settings #>> '{calendar,timeZone}' AS zone
      FROM rental_tenant_business_settings WHERE "tenantId"=${actor.tenantId} AND "workspaceId"=${actor.workspaceId}`);
    if (settings.length !== 1 || !isValidTimeZone(settings[0].zone)) throw new ConflictException("合作结算缺少有效营业时区");
    if (record.settlements.some(bill => bill.zone !== settings[0].zone || bill.lines.some(line => line.sources.some(row => row.kind !== "fixed"))))
      throw new ConflictException("原固定费时区或结算模式已变化");
    return { all, zone: settings[0].zone };
  }
  const share = record.terms.fee.mode === "share";
  if (share && !actor.has("rental-os:order:view")) throw new ForbiddenException("合作分摊需要原交易读取权限");
  let zone = "";
  for (const kind of ["asset", "lot"] as const) {
    const ids = record.receipts.filter(receipt => receipt.target.kind === kind).map(receipt => receipt.target.id);
    for (let index = 0; index < ids.length; index += 100) {
      const selected = ids.slice(index, index + 100);
      const batch = share ? await accounting.operatingBasis(tx, actor.tenantId, kind, selected, at.toISOString())
        : await accounting.leaseWorkBasis(tx, actor.tenantId, kind, selected);
      for (const [id, source] of batch) {
        if (source.scope.workspaceId !== actor.workspaceId || source.scope.actor !== actor.userId || zone && source.scope.zone !== zone)
          throw invalidPartner();
        zone = source.scope.zone;
        all.set(JSON.stringify([kind, id]), source.facts);
      }
    }
  }
  if (record.receipts.length !== all.size || record.settlements.some(bill => bill.zone !== zone)) throw invalidPartner();
  // 撤权、原件移除或门店变化不能经旧结算快照绕过。
  for (const settlement of record.settlements) for (const line of settlement.lines) {
    const facts = all.get(targetKey(line));
    if (!facts || line.sources.some(row => row.kind !== "fixed" && !facts.sourceLocations.some(ref =>
      ref.sourceId === row.sourceId && ref.source === (row.kind === "work_order" ? "work_order" : "order"))))
      throw new ForbiddenException("原结算来源已不在当前可见范围");
  }
  return { zone, all };
}

export async function partnerPreview<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, month: string, now: Date, handovers: readonly PartnerHandover[], history: History): Promise<PartnerPreview> {
  const { preview } = await settlementBasis(tx, accounting, actor, record, month, now, handovers, history);
  return preview;
}

async function settlementBasis<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, month: string, now: Date, handovers: readonly PartnerHandover[], history: History) {
  if (!record.activatedAt || !record.receipts.length) throw new ConflictException("合作协议尚无实际接收依据");
  const { all, zone } = await partnerBases(tx, accounting, actor, record, now);
  // 全部原件仍须核权。已确认单上的冻结行保留原争议号，只让同月其他接收继续追加。
  const deferredLines = record.terms.splitDisputed ? record.settlements
    .filter(bill => bill.month === month && bill.status === "confirmed")
    .flatMap(bill => bill.lines.filter(line => line.disputed).map(line => ({
      settlementId: bill.id, lineId: line.id, receiptId: line.receiptId
    }))) : [];
  const deferred = new Set(deferredLines.map(line => line.receiptId));
  const participating = record.receipts.filter(receipt => !deferred.has(receipt.id));
  for (const receipt of record.receipts) if (deferred.has(receipt.id)) all.delete(targetKey(receipt));
  const period = settlementPeriods(history, zone, now)(month);
  const ids = new Set<string>();
  if (record.terms.fee.mode === "share") for (const facts of all.values()) for (const row of facts.entries)
    if (row.month === month && row.source === "order") ids.add(row.sourceId);
  const currency = record.terms.currency;
  const taxes = await orderTaxes(tx, actor, ids, currency);
  const exits = new Map<string, PartnerHandover[]>();
  for (const exit of handovers) {
    const rows = exits.get(exit.receiptId) ?? [];
    rows.push(exit);
    exits.set(exit.receiptId, rows);
  }
  const rows = participating.map(receipt => settlementLine(record, receipt, all.get(targetKey(receipt)), period, taxes,
    exits.get(receipt.id) ?? []));
  const lines = rows.filter(line => line.sources.length || line.gaps.length || line.previouslyConfirmed);
  const difference = !lines.length || lines.some(line => line.difference === null) ? null : sumMoney(lines.map(row => row.difference!));
  const result = { month, currency, zone, termsRevision: record.termsRevision, lines, difference,
    ...(deferredLines.length && { deferredLines }) };
  const revisions = new Map([...all].map(([id, facts]) => [id, "rentPeriods" in facts
    ? [id, facts.revisions.filter(version => version !== facts.partnerCosts?.version), facts.rentPeriods]
    : [id, facts.revisions]] as const));
  const previewToken = requestFingerprint({ id: record.id, termsRevision: record.termsRevision, result,
    revisions: [...revisions.values()] });
  const hasChanges = lines.some(line => !unchangedLine(line, history.confirmed.get(line.receiptId)?.byMonth.get(month)));
  // 连同本月暂时无金额的接收一起冻结，避免争议期间漏掉新增费用。整单令牌继续沿用原口径。
  const receiptVersions = record.terms.splitDisputed && rows.length > 1
    ? Object.fromEntries(rows.map(row => [row.receiptId, requestFingerprint([row, revisions.get(targetKey(row))])]))
    : undefined;
  return { preview: { ...result, previewToken, hasChanges }, receiptVersions };
}

/** 重读所有获权原件后，仅允许明确冻结的接收发生变化。原版没有分行证据时必须重新对账。 */
function unchangedOutsideDispute(bill: PartnerRecord["settlements"][number], preview: PartnerPreview,
  current: Record<string, string> | undefined) {
  const before = bill.receiptVersions;
  if (!before || !current || !isDeepStrictEqual(bill.deferredLines, preview.deferredLines)
    || bill.termsRevision !== preview.termsRevision || bill.zone !== preview.zone
    || bill.currency !== preview.currency || Object.keys(before).length !== Object.keys(current).length) return false;
  const frozen = new Set(bill.lines.filter(line => line.disputed).map(line => line.receiptId));
  if (!frozen.size || frozen.size === bill.lines.length) return false;
  return Object.entries(current).every(([id, version]) => Object.hasOwn(before, id) && (frozen.has(id) || before[id] === version));
}

function sameSource(prior: Sources[number], row: Pick<Sources[number], "amount" | "revision" | "occurredAt" | "recordedAt">) {
  return row.amount === prior.amount && row.revision === prior.revision
    && row.occurredAt === prior.occurredAt && row.recordedAt === prior.recordedAt;
}

/** 比例为零或分摊尾差可让真实新增收退的应付差额为零。按原接收的当月来源判断是否重复确认。 */
function unchangedLine(line: PartnerSettlementLine, previous: PartnerSettlementLine | undefined) {
  return !!previous && line.difference === 0 && previous.base === line.base && previous.deductions === line.deductions
    && sameSources(line.sources, previous.sources);
}

function sameSources(current: Sources, previous: Sources) {
  return current.length === previous.length && current.every((row, index) => {
    const prior = previous[index];
    return row.kind === prior.kind && row.sourceId === prior.sourceId && row.key === prior.key && sameSource(prior, row)
      && (prior.workIncludedTax === undefined || row.workIncludedTax === prior.workIncludedTax)
      && (!prior.rent || sameRentSource(prior.rent, row.rent)) && (!prior.fixed || isDeepStrictEqual(row.fixed, prior.fixed));
  });
}

function sameRentSource(prior: RentSource, current: RentSource | undefined) {
  if (!current) return false;
  // 新增原件说明不重复确认旧款。原版已冻结的核减和冲销仍须逐字段一致。
  const original = { ...current };
  if (!prior.reduction) delete original.reduction;
  if (!prior.reversal) delete original.reversal;
  return isDeepStrictEqual(prior, original);
}

export async function partnerSettle<Tx extends RentalCoreFactTransaction>(tx: Tx, accounting: RentalAssetAccountingRepository<Tx>,
  actor: PartnerActor, record: PartnerRecord, input: SettlementInput, eventId: string, now: Date, handovers: readonly PartnerHandover[], history: History) {
  if (input.action === "reconcile") {
    const { preview: { hasChanges, ...preview }, receiptVersions } = await settlementBasis(tx, accounting, actor, record, input.month, now, handovers, history);
    if (preview.previewToken !== input.previewToken || !preview.lines.length) throw partnerConflict();
    const old = record.settlements.filter(row => row.month === input.month && row.status !== "superseded");
    if (old.some(row => (row.status !== "confirmed" || !record.terms.splitDisputed) && row.lines.some(line => line.disputed)))
      throw new ConflictException("请先沿原结算行解决争议");
    if (!hasChanges) throw new ConflictException("该月已确认，当前没有新的合作款来源或差额");
    for (const row of old) if (row.status !== "confirmed") row.status = "superseded";
    record.settlements.push({ ...preview, id: eventId, status: "reconciling", confirmedAt: null, accountRevision: null,
      ...(receiptVersions && { receiptVersions }),
      lines: preview.lines.map(row => ({ ...row, id: randomUUID(), disputed: false, confirmed: false })),
      payments: [], paymentStatus: null, paid: null, outstanding: null });
    return;
  }
  const bill = record.settlements.find(row => row.id === input.settlementId);
  if (!bill || bill.status === "superseded") throw new NotFoundException("未找到可办理的原结算单");
  if (input.action === "confirm" || input.action === "submit") {
    if (bill.status !== (input.action === "submit" ? "reconciling" : "submitted")) throw partnerConflict();
    const { preview, receiptVersions } = await settlementBasis(tx, accounting, actor, record, bill.month, now, handovers, history);
    if (preview.previewToken !== bill.previewToken && !unchangedOutsideDispute(bill, preview, receiptVersions))
      throw new ConflictException("原费用、退款或资产依据已变化，请重新对账");
    // 追加单对账后，原已确认行也可能刚被登记争议。不能借新单继续确认同一接收的差额。
    const eligible = bill.lines.filter(line => !line.disputed);
    const participating = new Set(eligible.map(line => line.receiptId));
    if (record.settlements.some(old => old.status === "confirmed" && old.month === bill.month && old.lines.some(line =>
      line.disputed && (!record.terms.splitDisputed || participating.has(line.receiptId)))))
      throw new ConflictException("请先沿原结算行解决争议");
    if (input.action === "submit") { bill.status = "submitted"; return; }
    const account = record.accounts.at(-1);
    // 仅显式冻结的行可在约定分拆时留待后续处理。缺证但未冻结的行不能被自动跳过。
    if (!eligible.length || eligible.length !== bill.lines.length && !record.terms.splitDisputed
      || eligible.some(line => line.gaps.length || line.difference === null || line.payable === null))
      throw new ConflictException("尚有未归集来源或未解争议，当前协议不能确认这些行");
    if (eligible.every(line => unchangedLine(line, history.confirmed.get(line.receiptId)?.byMonth.get(bill.month))))
      throw new ConflictException("未冻结的行均已确认，请核对原结算及争议行");
    const total = sumMoney(eligible.map(line => line.difference!));
    for (const line of eligible) line.confirmed = true;
    bill.status = "confirmed";
    bill.confirmedAt = now.toISOString();
    bill.accountRevision = account?.revision ?? null;
    bill.difference = total;
    bill.outstanding = total;
    bill.paymentStatus = paymentState(total, null);
    return;
  }
  const basis = await partnerBases(tx, accounting, actor, record, now);
  if (input.action === "dispute" || input.action === "resolve") {
    const line = bill.lines.find(row => row.id === input.lineId);
    if (!line || line.disputed === (input.action === "dispute")) throw partnerConflict();
    if (input.action === "resolve") {
      const previous = partnerClaimResolutions(history.timeline)
        .filter(resolution => resolution.lineId === line.id).at(-1)?.references ?? [];
      const references = input.claimReferences ?? previous;
      const removed = previous.filter(ref => !references.some(next => next.orderId === ref.orderId && next.caseId === ref.caseId));
      if (removed.length) await partnerClaimBooks(tx, actor, removed);
      if (references.length)
        await verifyPartnerClaimReferences(tx, accounting, actor, record, bill, line, references, history, basis.all, now);
    }
    line.disputed = input.action === "dispute";
    return;
  }
  if (!bill.confirmedAt || bill.status !== "confirmed" || bill.difference === null || bill.outstanding === null
    || input.currency !== bill.currency || Date.parse(input.occurredAt) > now.getTime()
    || Date.parse(input.occurredAt) < Date.parse(bill.confirmedAt)) throw partnerConflict();
  // 确认应付独立于实付。未指定账户的原单在首次核款时绑定，之后只沿原账户办理。
  const account = bill.accountRevision === null ? record.accounts.at(-1) : record.accounts.find(row => row.revision === bill.accountRevision);
  if (!account || Date.parse(account.verifiedAt) > Date.parse(input.occurredAt))
    throw new ConflictException("须提供付款发生前已核验的收款主体与账户");
  const allocations = partnerPaymentAllocations(bill, input);
  let paymentId: string | null = null, channel: string;
  if (input.action === "pay") {
    if (input.accountRevision !== account.revision || input.beneficiary !== account.beneficiary
      || !record.terms.splitDisputed && bill.lines.some(line => line.disputed) || bill.difference <= 0)
      throw new ConflictException("请核对原确认账户、应付差额与冻结争议行");
    channel = input.channel;
  } else {
    const prior = bill.payments.find(row => row.id === input.paymentId && row.action === "pay");
    if (!prior || prior.accountRevision !== account.revision || prior.beneficiary !== account.beneficiary) throw invalidPartner();
    paymentId = prior.id;
    channel = prior.channel;
  }
  await assertAssetPaymentReferenceAvailable(tx, actor.tenantId, actor.workspaceId, input.reference);
  bill.accountRevision = account.revision;
  bill.payments.push({ id: eventId, action: input.action, paymentId, allocations, amount: input.amount, currency: input.currency,
    reference: input.reference, occurredAt: new Date(input.occurredAt).toISOString(), recordedAt: now.toISOString(),
    beneficiary: account.beneficiary, channel, accountRevision: account.revision, evidenceReference: input.evidenceReference });
  const position = partnerPaymentPosition(bill);
  if (position.paid === null) throw invalidPartner();
  bill.paid = position.paid;
  bill.outstanding = sumMoney([bill.difference, -position.paid]);
  bill.paymentStatus = position.paymentStatus;
}
