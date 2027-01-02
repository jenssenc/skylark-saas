/** 逐损失只投影已核原款和明确分款。保险批准、客户应收与合作责任分别列示，原资金账保持唯一。 */
import { ConflictException } from "@nestjs/common";
import type { ClaimOrigin, InspectionClaimItem } from "./inspection-claims";
import type { RentalCurrency } from "./contracts";
import type { ClaimLedger } from "./postgres-insurance-claims";
import { claimFundLink, insuranceClaimFundLinks, type ClaimFundReference, type InsuranceClaimDetail,
  type InsuranceClaimFundLine, type InsuranceClaimFundLinks,
  type InsuranceClaimFundSources, type InsuranceClaimLossFunds } from "./insurance-claim";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { partnerDeductionKey } from "./partner-claim-reference";
import { inspectionClaimFundLinks, type InspectionClaimFundLinks } from "./inspection-claim-fund-links";
import { sumMoney } from "./money";
import { insuranceCompareTime } from "./rental-insurance-policy";

type Funds = Pick<InsuranceClaimFundSources, "customerFunds" | "partner"> & { currency: RentalCurrency };
type Scope = Pick<InsuranceClaimDetail, "orderId" | "caseId"> & { insuranceId?: string };
type FundLinks = InsuranceClaimFundLinks | InspectionClaimFundLinks;
const lossKey = (source: ClaimOrigin) => JSON.stringify([source.inspectionId, source.exceptionIndex]);
const fundKey = (ref: ClaimFundReference) => ref.kind === "insurance_transaction"
  ? JSON.stringify([ref.kind, ref.insuranceId, ref.transactionId]) : JSON.stringify([ref.kind, ref.eventId]);
export { fundKey as claimFundReferenceKey };
const unique = (values: string[]) => [...new Set(values)].sort();
const invalid = () => new ConflictException("原分款、损失版本或逐笔余额待核");
const allocatedMoney = (line: InsuranceClaimFundLine) => line.verified && line.gaps.every(gap =>
  gap === "compensation_contract_unverified" || gap === "fund_loss_allocation_unverified");

/** 未分款为订单资金的派生提示。只在同次获权投影覆盖每笔可关联原款后移除，原资金版本保持原样。 */
export function reconciledCustomerFundGaps(customer: Funds["customerFunds"], lines: readonly InsuranceClaimFundLine[],
  complete: boolean, gaps: readonly string[]) {
  const pending = "order_funds_not_allocated_to_loss";
  const events = customer?.events.filter(event => event.amount > 0 && (event.action === "capture" || event.action === "capture_refund"
    || event.instrument === "rental" && ["initiate", "append", "refund"].includes(event.action))) ?? [];
  const byEvent = new Map(lines.flatMap(line => line.reference.kind === "customer_funding_event" ? [[line.reference.eventId, line] as const] : []));
  const resolved = complete && customer !== null && customer.pending.length === 0 && events.length > 0
    && customer.gaps.every(gap => gap === pending) && events.every(event => {
      const line = byEvent.get(event.id);
      return line?.reference.kind === "customer_funding_event" && line.reference.version === hash(event)
        && line.verified && !line.gaps.length && line.currency === event.currency && line.amount === event.amount
        && line.unrelatedAmount !== null && line.unassignedAmount === 0
        && sumMoney([line.unrelatedAmount, ...line.allocations.map(part => part.amount)]) === event.amount;
    });
  return { customerFunds: resolved ? { ...customer, gaps: customer.gaps.filter(gap => gap !== pending) } : customer,
    gaps: unique(gaps.filter(gap => gap !== pending || !resolved)) };
}

function originalLines(detail: Pick<InsuranceClaimDetail, "insuranceId" | "payments"> | null, customer: Funds["customerFunds"]) {
  const lines: InsuranceClaimFundLine[] = detail ? detail.payments.map(payment => ({
    reference: { kind: "insurance_transaction", insuranceId: detail.insuranceId, transactionId: payment.transactionId,
      version: payment.transactionVersion }, amount: payment.amount, currency: payment.currency, occurredAt: payment.occurredAt,
    instrument: "insurance", direction: payment.direction, beneficiary: payment.beneficiary,
    verified: payment.verifiedAt !== null && !payment.conflict, original: null, allocations: [], unrelatedAmount: null,
    unassignedAmount: payment.amount, gaps: payment.conflict ? ["insurance_transaction_conflict"]
      : payment.verifiedAt === null ? ["insurance_payment_unverified"] : []
  })) : [];
  const payments = new Map(detail?.payments.map(payment => [payment.transactionId, payment]));
  if (detail) for (const line of lines) {
    if (line.reference.kind !== "insurance_transaction") continue;
    const payment = payments.get(line.reference.transactionId)!;
    const original = payment.originalTransactionId && payments.get(payment.originalTransactionId);
    if (original) line.original = { kind: "insurance_transaction", insuranceId: detail.insuranceId,
      transactionId: original.transactionId, version: original.transactionVersion };
  }
  const events = new Map(customer?.events.map(event => [event.id, event]));
  const reference = (event: NonNullable<Funds["customerFunds"]>["events"][number]): ClaimFundReference =>
    ({ kind: "customer_funding_event", eventId: event.id, version: hash(event) });
  for (const event of customer?.events ?? []) {
    const receipt = event.instrument === "rental" && (event.action === "initiate" || event.action === "append");
    const refund = event.instrument === "rental" && event.action === "refund"
      || event.instrument === "deposit" && event.action === "capture_refund";
    const capture = event.instrument === "deposit" && event.action === "capture";
    // 退余押未承担任何损失。抵扣实退只沿原抵扣分款，不能再次消费原收押。
    if (!receipt && !refund && !capture) continue;
    const original = event.originalEventId && events.get(event.originalEventId);
    const gaps = [...event.gaps];
    if (event.accounting !== "original_recorded_funds" || !event.receipt) gaps.push("funding_receipt_unverified");
    lines.push({ reference: reference(event), amount: event.amount, currency: event.currency, occurredAt: event.occurredAt,
      instrument: event.instrument, direction: refund ? "refund" : capture ? "capture" : "receipt",
      beneficiary: refund ? "order_customer" : "tenant", verified: gaps.length === 0,
      original: original ? reference(original) : null, allocations: [], unrelatedAmount: null,
      unassignedAmount: event.amount, gaps: unique(gaps) });
  }
  return lines;
}

/** 仅在所有原申请始终只有同一项损失时，整笔案件款才有唯一对象；变更过清单不能套用当前单项。 */
function uniqueRequestedLoss(ledger: ClaimLedger, items: Map<string, InspectionClaimItem>) {
  const applications = [...ledger.applications.values()];
  const first = applications[0]?.request.losses;
  if (!first || first.length !== 1) return null;
  const key = lossKey(first[0].source);
  const item = items.get(key);
  if (!item) return null;
  const target = hash([item.allocationId, item.itemGroupId, item.assetId, item.quantity]);
  if (applications.some(row => row.request.losses.length !== 1 || row.request.losses.some(loss =>
    lossKey(loss.source) !== key || hash([loss.allocationId, loss.itemGroupId, loss.assetId, loss.quantity]) !== target))
    || ledger.decision?.decisions.some(row => lossKey(row.source) !== key)) return null;
  return item;
}

function applyLinks(scope: Scope, lines: InsuranceClaimFundLine[], items: Map<string, InspectionClaimItem>,
  input: FundLinks | null) {
  if (!input) return { revision: 0, gaps: [] as string[] };
  const schema = scope.insuranceId === undefined ? inspectionClaimFundLinks : insuranceClaimFundLinks;
  const parsed = schema.safeParse(input).data;
  if (!parsed || parsed.orderId !== scope.orderId || parsed.caseId !== scope.caseId
    || ("insuranceId" in parsed ? parsed.insuranceId : undefined) !== scope.insuranceId)
    throw invalid();
  const byKey = new Map(lines.map(line => [fundKey(line.reference), line]));
  const used = new Set<string>(), gaps: string[] = [];
  for (const link of parsed.links) {
    const command = claimFundLink.parse(link.input), key = fundKey(command.reference), line = byKey.get(key);
    if (used.has(key) || link.revision > parsed.revision || Date.parse(link.recordedAt) > Date.now()) throw invalid();
    used.add(key);
    if (!line || !line.verified || hash(line.reference) !== hash(command.reference) || command.currency !== line.currency
      || command.allocations.some(row => items.get(lossKey(row.source))?.revision !== row.inspectionRevision)
      || sumMoney([command.unrelatedAmount, ...command.allocations.map(row => row.amount)]) !== line.amount) {
      if (line) line.gaps.push("fund_link_source_changed");
      gaps.push("fund_link_source_changed");
      continue;
    }
    line.allocations = command.allocations.map(row => ({ ...row, basis: "recorded_reference", contractReference: command.contractReference,
      linkRevision: link.revision }));
    line.unrelatedAmount = command.unrelatedAmount;
    line.unassignedAmount = 0;
  }
  return { revision: parsed.revision, gaps };
}

function applyOrigins(lines: InsuranceClaimFundLine[], ledger: ClaimLedger | null, items: Map<string, InspectionClaimItem>) {
  const single = ledger ? uniqueRequestedLoss(ledger, items) : null;
  for (const line of lines) {
    if (!single || line.instrument !== "insurance" || line.direction !== "payment" || !line.verified
      || line.allocations.length || line.unrelatedAmount !== null || line.gaps.includes("fund_link_source_changed")) continue;
    line.allocations = [{ source: { inspectionId: single.inspectionId, exceptionIndex: single.exceptionIndex },
      inspectionRevision: single.revision, amount: line.amount, basis: "single_loss_request", purpose: null,
      contractReference: null, linkRevision: null }];
    line.unrelatedAmount = 0;
    line.unassignedAmount = 0;
  }
  const byKey = new Map(lines.map(line => [fundKey(line.reference), line]));
  for (const line of lines) {
    if (line.direction !== "recovery" || !line.verified || !line.original || line.allocations.length || line.unrelatedAmount !== null
      || line.gaps.includes("fund_link_source_changed")) continue;
    const original = byKey.get(fundKey(line.original));
    if (!original?.verified || original.unassignedAmount || original.unrelatedAmount !== 0 || original.allocations.length !== 1) continue;
    line.allocations = [{ ...original.allocations[0], amount: line.amount, basis: "original_transaction" }];
    line.unrelatedAmount = 0;
    line.unassignedAmount = 0;
  }
  // 逐笔退款、追回只能消耗对应原分款。多损失退款没有逐笔引用时不按比例摊回。
  const returns = new Map<string, InsuranceClaimFundLine[]>();
  for (const line of lines) {
    if (line.direction !== "recovery" && line.direction !== "refund") continue;
    if (!line.original) { line.gaps.push("original_fund_allocation_unverified"); continue; }
    const key = fundKey(line.original), rows = returns.get(key) ?? [];
    rows.push(line); returns.set(key, rows);
  }
  for (const [key, rows] of returns) {
    const original = byKey.get(key);
    if (!original || !original.verified || original.gaps.length || original.unassignedAmount > 0
      || rows.some(line => hash(line.original) !== hash(original.reference) || line.currency !== original.currency
        || line.instrument !== original.instrument || !(insuranceCompareTime(original.occurredAt, line.occurredAt) <= 0)
        || (line.direction === "recovery" ? original.direction !== "payment" || line.beneficiary !== original.beneficiary
          : original.direction !== (line.instrument === "deposit" ? "capture" : "receipt")))) {
      rows.forEach(line => line.gaps.push("original_fund_allocation_unverified"));
      continue;
    }
    const totals = new Map<string, number>([["unrelated", sumMoney(rows.map(line => line.unrelatedAmount ?? 0))]]);
    for (const line of rows) for (const allocation of line.allocations) {
      const allocationKey = JSON.stringify([lossKey(allocation.source), allocation.purpose]);
      totals.set(allocationKey, sumMoney([totals.get(allocationKey) ?? 0, allocation.amount]));
    }
    const available = new Map<string, number>();
    available.set("unrelated", original.unrelatedAmount ?? 0);
    for (const allocation of original.allocations) {
      const allocationKey = JSON.stringify([lossKey(allocation.source), allocation.purpose]);
      available.set(allocationKey, sumMoney([available.get(allocationKey) ?? 0, allocation.amount]));
    }
    // 累计超退使这组原款分配整体待核，返回顺序不能决定哪笔退款参与净额。
    if ([...totals].some(([allocationKey, total]) => total > (available.get(allocationKey) ?? 0)))
      rows.forEach(line => line.gaps.push("original_fund_allocation_overdrawn"));
  }
}

function customerLiability(item: InspectionClaimItem): NonNullable<InsuranceClaimLossFunds["customerLiability"]> | null {
  if (item.review === "pending" || item.chargeNet === null || item.reviewedAt === null
    || item.gaps.includes("charge_unverified")) return null;
  // chargeNet 已由原读取核完整冲销、替换及复核顺序。首次裁定取原首笔 fromAmount，后续减费与原免赔分别保留。
  return { initialCharge: item.adjustments[0]?.fromAmount ?? item.chargeNet, currentCharge: item.chargeNet,
    reduced: sumMoney(item.adjustments.map(row => Math.max(0, sumMoney([row.fromAmount, -row.toAmount])))),
    increased: sumMoney(item.adjustments.map(row => Math.max(0, sumMoney([row.toAmount, -row.fromAmount])))),
    reviewedAt: item.reviewedAt, adjustments: structuredClone(item.adjustments) };
}

function lossFunds(item: InspectionClaimItem, lines: InsuranceClaimFundLine[], funds: Funds): InsuranceClaimLossFunds {
  const source = { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex }, key = lossKey(source);
  const gaps: string[] = [...item.gaps];
  const rows = lines.flatMap(line => line.allocations.filter(row => lossKey(row.source) === key).map(allocation => ({ line, allocation })));
  const valid = rows.filter(({ line }) => allocatedMoney(line));
  const relevant = lines.filter(line => line.unassignedAmount > 0 || line.allocations.some(row => lossKey(row.source) === key));
  const incomplete = relevant.filter(line => line.unassignedAmount > 0 || !allocatedMoney(line));
  const insurance: InsuranceClaimLossFunds["insurance"] = { tenant: null, order_customer: null, repairer: null };
  for (const party of ["tenant", "order_customer", "repairer"] as const) {
    const selected = valid.filter(({ line }) => line.instrument === "insurance" && line.beneficiary === party);
    if (!selected.length || incomplete.some(line => line.instrument === "insurance" && line.beneficiary === party)) continue;
    const paid = sumMoney(selected.filter(({ line }) => line.direction === "payment").map(row => row.allocation.amount));
    const recovered = sumMoney(selected.filter(({ line }) => line.direction === "recovery").map(row => row.allocation.amount));
    insurance[party] = { paid, recovered, net: sumMoney([paid, -recovered]) };
  }
  const customerRows = valid.filter(({ line }) => line.instrument !== "insurance");
  // 只有原资金域能证明未使用预授权。缺少抵扣原件时仍逐笔列收退，不能据此算客户最终承担。
  const customerComplete = funds.customerFunds !== null && funds.customerFunds.rental !== null
    && funds.customerFunds.deposit !== null && funds.customerFunds.preauthorization?.captured === 0
    && funds.customerFunds.pending.length === 0;
  let customer: InsuranceClaimLossFunds["customer"] = null;
  if (customerRows.length && customerComplete && !incomplete.some(line => line.instrument !== "insurance")) {
    const received = sumMoney(customerRows.filter(({ line }) => line.direction === "receipt").map(row => row.allocation.amount));
    const refunded = sumMoney(customerRows.filter(({ line }) => line.direction === "refund").map(row => row.allocation.amount));
    const captured = sumMoney(customerRows.filter(({ line }) => line.direction === "capture").map(row => row.allocation.amount));
    customer = { received, refunded, captured, net: sumMoney([received, captured, -refunded]) };
  }
  const partnerLoss = funds.partner?.losses.find(loss => lossKey(loss.source) === key);
  const partnerLines = new Map(funds.partner?.lines.map(line => [line.key, line]));
  const partnerReferences = new Map<string, NonNullable<InsuranceClaimLossFunds["partner"]>["references"][number]>();
  const deductions = new Set<string>();
  for (const ref of partnerLoss?.references ?? []) {
    const line = partnerLines.get(ref.lineKey);
    if (ref.state !== "resolved" || ref.gaps.length || !line?.confirmed || line.disputed || line.status === "superseded") continue;
    const referenceKey = JSON.stringify([ref.lineKey, ref.revision]);
    const deductionKey = JSON.stringify([referenceKey, partnerDeductionKey(ref.deduction)]);
    if (deductions.has(deductionKey)) continue;
    deductions.add(deductionKey);
    // 同一责任修订可核定多个原扣项。逐扣项去重后才合成原对外行，保留责任与实付的边界。
    const previous = partnerReferences.get(referenceKey);
    partnerReferences.set(referenceKey, { lineKey: ref.lineKey, revision: ref.revision,
      amount: sumMoney([previous?.amount ?? 0, ref.amount]) });
  }
  const references = [...partnerReferences.values()].sort((a, b) => a.lineKey.localeCompare(b.lineKey) || a.revision - b.revision);
  const responsibility = references.length ? sumMoney(references.map(ref => ref.amount)) : null;
  if (partnerLoss) gaps.push(...partnerLoss.gaps);
  const sameLoss = valid.filter(({ allocation }) => allocation.purpose === "same_loss" && !!allocation.contractReference);
  const liability = customerLiability(item);
  let customerSameLoss: InsuranceClaimLossFunds["customerSameLoss"] = null;
  if (customer !== null && customerRows.every(({ allocation }) => allocation.purpose !== null && !!allocation.contractReference)) {
    const customerFunds = sameLoss.filter(({ line }) => line.instrument !== "insurance");
    const received = sumMoney(customerFunds.filter(({ line }) => line.direction === "receipt").map(row => row.allocation.amount));
    const captured = sumMoney(customerFunds.filter(({ line }) => line.direction === "capture").map(row => row.allocation.amount));
    const refunded = sumMoney(customerFunds.filter(({ line }) => line.direction === "refund").map(row => row.allocation.amount));
    const net = sumMoney([received, captured, -refunded]);
    customerSameLoss = { received, captured, refunded, net,
      refundPending: liability === null ? null : Math.max(0, sumMoney([net, -liability.currentCharge])) };
  }
  // 原责任核减后仍沿原收款逐笔确认实退，独立费用沿各自合同用途核对。
  const customerOverpayment = customerSameLoss?.refundPending ?? null;
  if (customerOverpayment !== null && customerOverpayment > 0) gaps.push("customer_refund_pending");
  const amounts = sameLoss.filter(({ line }) => line.instrument !== "insurance" || line.beneficiary === "tenant")
    .map(({ line, allocation }) => (line.direction === "refund" || line.direction === "recovery" ? -1 : 1) * allocation.amount);
  const tenantIncomplete = !customerComplete || incomplete.some(line => line.instrument !== "insurance" || line.beneficiary === "tenant")
    || relevant.some(line => (line.instrument !== "insurance" || line.beneficiary === "tenant")
      && line.allocations.some(allocation => lossKey(allocation.source) === key && allocation.purpose === null));
  const tenantCompensation = amounts.length && !tenantIncomplete ? sumMoney(amounts) : null;
  const unresolved = !customerComplete || relevant.some(line => line.unassignedAmount > 0 || line.gaps.length || !line.verified
    || line.allocations.some(allocation => lossKey(allocation.source) === key && allocation.purpose === null));
  if (unresolved) gaps.push("loss_funds_scope_unverified");
  if (rows.some(({ line }) => !allocatedMoney(line))) gaps.push("loss_funds_unverified");
  if (responsibility !== null) gaps.push("partner_responsibility_not_payment");
  const compensationExcess = tenantCompensation !== null && item.assessed !== null
    && !item.gaps.includes("charge_unverified")
    ? Math.max(0, sumMoney([tenantCompensation, -item.assessed])) : null;
  if (compensationExcess !== null && compensationExcess > 0) gaps.push("duplicate_compensation");
  return { source, inspectionRevision: item.revision, currency: funds.currency, assessed: item.assessed, customerCharge: item.chargeNet,
    waiverReduction: item.interests.find(interest => interest.kind === "liability_reduction")?.amount ?? null,
    insurance, customer, customerLiability: liability, customerSameLoss, customerOverpayment,
    partner: funds.partner ? { responsibility, references } : null,
    tenantCompensation, compensationExcess, gaps: unique(gaps) };
}

function projectFunds(scope: Scope, originalSourceVersion: string, ledger: ClaimLedger | null, items: readonly InspectionClaimItem[],
  funds: Funds, links: FundLinks | null, allocations: InsuranceClaimFundLine[]) {
  const byLoss = new Map(items.map(item => [lossKey(item), item]));
  if (byLoss.size !== items.length) throw invalid();
  if (new Set(allocations.map(line => fundKey(line.reference))).size !== allocations.length) throw invalid();
  for (const line of allocations) if (line.currency !== funds.currency) line.gaps.push("fund_currency_conflict");
  const linkResult = applyLinks(scope, allocations, byLoss, links);
  applyOrigins(allocations, ledger, byLoss);
  for (const line of allocations) {
    if (line.unassignedAmount) line.gaps.push("fund_loss_allocation_unverified");
    if (line.allocations.some(allocation => allocation.purpose === null)) line.gaps.push("compensation_contract_unverified");
    line.gaps = unique(line.gaps);
  }
  allocations.sort((a, b) => fundKey(a.reference).localeCompare(fundKey(b.reference)));
  // 旧账超占和未能读取原账都不能用单案原款推出逐损失实得。保留原行，供有权经办人按原件更正。
  const unavailable = !links ? "fund_links_unverified" : links.correctionRequired ? "fund_links_require_correction" : null;
  if (unavailable) linkResult.gaps.push(unavailable);
  const losses = items.map(item => {
    const result = lossFunds(item, allocations, funds);
    if (!unavailable) return result;
    return { ...result, insurance: { tenant: null, order_customer: null, repairer: null }, customer: null,
      customerSameLoss: null, customerOverpayment: null, tenantCompensation: null, compensationExcess: null,
      gaps: unique([...result.gaps.filter(gap => gap !== "duplicate_compensation" && gap !== "customer_refund_pending"), unavailable]) };
  }).sort((a, b) => lossKey(a.source).localeCompare(lossKey(b.source)));
  return { allocations, losses, linkRevision: linkResult.revision,
    ...(links && { linkSourceVersion: links.sourceVersion }),
    ...(links?.correctionRequired && { correctionRequired: true as const }),
    gaps: unique([...linkResult.gaps, ...allocations.flatMap(line => line.gaps), ...losses.flatMap(loss => loss.gaps)]),
    sourceVersion: hash([originalSourceVersion, funds.customerFunds?.sourceVersion ?? null,
      funds.partner?.sourceVersion ?? null, links?.sourceVersion ?? null, allocations, losses]) };
}

export function projectInsuranceClaimFunds(detail: InsuranceClaimDetail, ledger: ClaimLedger, items: readonly InspectionClaimItem[],
  funds: Funds, links: InsuranceClaimFundLinks | null = null) {
  const result = projectFunds(detail, detail.sourceVersion, ledger, items, funds, links, originalLines(detail, funds.customerFunds));
  const byFund = new Map(result.allocations.map(line => [fundKey(line.reference), line]));
  const transactions: InsuranceClaimFundSources["transactions"] = detail.payments.map(payment => {
    const line = byFund.get(fundKey({ kind: "insurance_transaction", insuranceId: detail.insuranceId,
      transactionId: payment.transactionId, version: payment.transactionVersion }))!;
    return { requestId: payment.requestId, transactionId: payment.transactionId, originalTransactionId: payment.originalTransactionId,
      beneficiary: payment.beneficiary, verified: line.verified, amountScope: "insurance_case", gaps: line.gaps };
  });
  return { ...result, transactions };
}

/** 同案其他获权账源使用同一逐笔核验，原款和申请仍归对应保险或普通案件账。 */
export function projectClaimFundScope(scope: Scope, sourceVersion: string, ledger: ClaimLedger | null,
  payments: InsuranceClaimDetail["payments"], items: readonly InspectionClaimItem[], funds: Funds, links: FundLinks) {
  const insurance = scope.insuranceId ? { insuranceId: scope.insuranceId, payments } : null;
  return projectFunds(scope, sourceVersion, ledger, items, funds, links, originalLines(insurance, funds.customerFunds));
}

export interface ClaimFundReconciliationSource {
  scope: Scope;
  projection: ReturnType<typeof projectFunds>;
}

function originalFundIdentity(line: InsuranceClaimFundLine) {
  return { reference: line.reference, amount: line.amount, currency: line.currency, occurredAt: line.occurredAt,
    instrument: line.instrument, direction: line.direction, beneficiary: line.beneficiary, original: line.original };
}

/** 同一原客户交易只列一次，各原账的明确份额分别保留。缺少某账或原件冲突时不推定总实得。 */
export function reconcileClaimFundScopes(items: readonly InspectionClaimItem[], funds: Funds,
  sources: readonly ClaimFundReconciliationSource[], complete: boolean) {
  const lines = new Map<string, { line: InsuranceClaimFundLine; assigned: boolean }>();
  const seen = new Set<string>(), gaps: string[] = [];
  const ordered = [...sources].sort((a, b) => JSON.stringify(a.scope).localeCompare(JSON.stringify(b.scope)));
  for (const { scope, projection } of ordered) {
    const scopeKey = JSON.stringify([scope.orderId, scope.caseId, scope.insuranceId ?? null]);
    if (seen.has(scopeKey)) throw invalid();
    seen.add(scopeKey);
    if (!projection.linkSourceVersion || projection.correctionRequired) complete = false;
    if (projection.gaps.includes("fund_link_source_changed")) complete = false;
    gaps.push(...projection.gaps.filter(gap => gap === "fund_links_unverified"
      || gap === "fund_links_require_correction" || gap === "fund_link_source_changed"));
    for (const original of projection.allocations) {
      const key = fundKey(original.reference), entry = lines.get(key);
      if (entry && hash(originalFundIdentity(entry.line)) !== hash(originalFundIdentity(original))) throw invalid();
      const combined = entry ?? { line: { ...structuredClone(original), allocations: [], gaps: [] }, assigned: false };
      combined.line.verified &&= original.verified;
      combined.assigned ||= original.unrelatedAmount !== null;
      // 空账也会看见整单退款。其尚未分款的关系缺口不应覆盖另一原账已核的退款份额。
      const linked = original.allocations.length > 0 || original.unrelatedAmount !== null;
      combined.line.gaps.push(...original.gaps.filter(gap => gap !== "fund_loss_allocation_unverified"
        && gap !== "compensation_contract_unverified" && (linked || gap !== "original_fund_allocation_unverified"
          && gap !== "original_fund_allocation_overdrawn")));
      combined.line.allocations.push(...original.allocations.map(allocation => ({ ...structuredClone(allocation),
        recordedIn: { caseId: scope.caseId, insuranceId: scope.insuranceId ?? null } })));
      lines.set(key, combined);
    }
  }
  const allocations = [...lines.values()].map(({ line, assigned }) => {
    const amount = sumMoney(line.allocations.map(allocation => allocation.amount));
    if (amount > line.amount) line.gaps.push("fund_link_allocation_overdrawn");
    line.unrelatedAmount = assigned && amount <= line.amount ? sumMoney([line.amount, -amount]) : null;
    line.unassignedAmount = assigned && amount <= line.amount ? 0 : Math.max(0, sumMoney([line.amount, -amount]));
    return line;
  }).sort((a, b) => fundKey(a.reference).localeCompare(fundKey(b.reference)));
  // 各账原已核退款关系仍须在合并后的原款及用途上守恒，不能以另一个账的份额补缺。
  applyOrigins(allocations, null, new Map(items.map(item => [lossKey(item), item])));
  for (const line of allocations) {
    if (line.unassignedAmount) line.gaps.push("fund_loss_allocation_unverified");
    if (line.allocations.some(allocation => allocation.purpose === null)) line.gaps.push("compensation_contract_unverified");
    line.gaps = unique(line.gaps);
  }
  const losses = items.map(item => {
    const result = lossFunds(item, allocations, funds);
    if (complete) return result;
    return { ...result, insurance: { tenant: null, order_customer: null, repairer: null }, customer: null,
      customerSameLoss: null, customerOverpayment: null, tenantCompensation: null, compensationExcess: null,
      gaps: unique([...result.gaps.filter(gap => gap !== "duplicate_compensation" && gap !== "customer_refund_pending"), "case_fund_sources_unverified"]) };
  }).sort((a, b) => lossKey(a.source).localeCompare(lossKey(b.source)));
  if (!complete) gaps.push("case_fund_sources_unverified");
  return { allocations, losses, complete,
    gaps: unique([...gaps, ...allocations.flatMap(line => line.gaps), ...losses.flatMap(loss => loss.gaps)]),
    sourceVersion: hash([ordered.map(source => [source.scope, source.projection.sourceVersion]), complete, allocations, losses]) };
}

/** 普通案件只接客户原款和明确合作责任。保险原申请的唯一对象推定仅供保险入口使用。 */
export function projectInspectionClaimFunds(scope: Pick<Scope, "orderId" | "caseId">, sourceVersion: string,
  items: readonly InspectionClaimItem[], funds: Funds, links: InspectionClaimFundLinks) {
  return projectFunds({ orderId: scope.orderId, caseId: scope.caseId }, sourceVersion, null, items, funds, links,
    originalLines(null, funds.customerFunds));
}
