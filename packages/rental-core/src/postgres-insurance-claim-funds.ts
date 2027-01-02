/** 普通争议和保险核款共用原单收退与逐项费用。没有分款凭据时，资金只归订单。 */
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { getRequestLocationIds } from "@rental-os/platform-server/request-identity";
import type { RentalApplication } from "./application";
import { assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import type { InsuranceClaimCustomerFunds } from "./insurance-claim";
import type { InspectionClaimItem } from "./inspection-claims";
import { cashEvidenceAmount as amount, cashEvidenceTime as instant, readOrderCashEvidence } from "./postgres-order-cash-evidence";
import { requestFingerprint } from "./postgres-idempotency";
import { getRentalHumanRequestIdentity } from "./server-fact-context";

type Tx = Prisma.TransactionClient;
type Scope = { tenantId: string; workspaceId: string; orderId: string; caseId: string };
type Reader = Pick<RentalApplication["foundation"]["funding"], "readOrderExplanationFacts">;
type Projection = InsuranceClaimCustomerFunds["events"][number];
const invalid = () => new ConflictException("原客户资金、收退凭据或原款关系待核");
const unique = (values: string[]) => [...new Set(values)].sort();

export async function readInsuranceClaimCustomerFunds(tx: Tx, scope: Scope, items: readonly InspectionClaimItem[], funding: Reader)
  : Promise<{ customer: InsuranceClaimCustomerFunds; sourceOrderUpdatedAt: string }> {
  if (!tx || "$transaction" in tx || Object.values(scope).some(id => !assetProfileId.safeParse(id).success))
    throw new BadRequestException("案件资金须沿原案件事务读取");
  const identity = structuredClone(getRentalHumanRequestIdentity()), locations = structuredClone(getRequestLocationIds());
  const binding = requestFingerprint([identity, locations]);
  // 原资金服务再次核当前财务、订单、本人及地点范围，未取得授权时不读取辅助原件。
  const facts = await funding.readOrderExplanationFacts(scope.tenantId, scope.workspaceId, scope.orderId, tx);
  const currency = RENTAL_CURRENCY_CODES.find(code => code === facts.currency);
  if (!currency || !items.length || items.length > 100 || items.some(item => item.caseId !== scope.caseId)) throw invalid();
  const { tenantId, workspaceId, orderId, caseId } = scope;
  const { events, payments, refunds, dispositions, receipts } = await readOrderCashEvidence(tx, scope, facts);
  const paymentById = new Map(payments.map(row => [row.id, row]));
  const gaps: string[] = [];
  // 收押、退押或冻结本身均不抵偿损失。仅原收退和确有抵扣的金额需要继续核对损失归属。
  if (events.some(row => row.amount > 0 && (row.action === "capture" || row.action === "capture_refund" || row.instrument === "rental"
    && ["initiate", "append", "refund"].includes(row.action)))) gaps.push("order_funds_not_allocated_to_loss");
  if (facts.rentalCash.coverage !== "available") gaps.push("rental_funds_unverified");
  if (facts.deposit.coverage !== "available") gaps.push("deposit_funds_unverified");
  if (facts.preauthorization.coverage !== "available") gaps.push("preauthorization_unverified");
  const pending: InsuranceClaimCustomerFunds["pending"] = [];
  const missingFunding = new Set<string>();
  for (const payment of payments) {
    if (payment.currency !== currency || !["rental", "deposit", "preauthorization"].includes(payment.instrument)) throw invalid();
    if (["pending", "processing", "unknown", "verified_pending_funding", "funding_failed"].includes(payment.status)) pending.push({ kind: "payment", id: payment.id,
      originalPaymentId: null, amount: amount(payment.amount), currency, status: payment.status, recordedAt: instant(payment.createdAt) });
    if (["paid", "verified_pending_funding", "funding_failed"].includes(payment.status)
      && !receipts.has(JSON.stringify(["online_payment", payment.id]))) {
      gaps.push("payment_funding_missing");
      missingFunding.add(payment.instrument);
    }
  }
  for (const refund of refunds) {
    const payment = paymentById.get(refund.paymentIntentId);
    if (!payment) throw invalid();
    if (refund.currency !== currency) throw invalid();
    if (["pending", "accepted", "funding_pending"].includes(refund.status)) pending.push({ kind: "refund", id: refund.id,
      originalPaymentId: refund.paymentIntentId, amount: amount(refund.amount), currency,
      status: refund.status, recordedAt: instant(refund.createdAt) });
    if (["succeeded", "funding_pending"].includes(refund.status)
      && !receipts.has(JSON.stringify(["online_refund", refund.id]))) {
      gaps.push("refund_funding_missing");
      missingFunding.add(payment.instrument);
    }
  }
  for (const receipt of facts.offlineRegistrations) if (receipt.status === "pending") pending.push({ kind: "offline_registration",
    id: receipt.id, originalPaymentId: null, amount: receipt.amount, currency,
    status: receipt.status, recordedAt: receipt.registeredAt });
  const incomplete = (instrument: Projection["instrument"]) => events.some(row => row.instrument === instrument && row.action !== "fail" && row.gaps.length)
    || missingFunding.has(instrument);
  const losses: InsuranceClaimCustomerFunds["losses"] = items.map(item => ({
    source: { inspectionId: item.inspectionId, exceptionIndex: item.exceptionIndex }, inspectionRevision: item.revision,
    assessed: item.assessed, customerCharge: item.chargeNet, charges: structuredClone(item.charges),
    adjustments: structuredClone(item.adjustments), response: structuredClone(item.response),
    // 原免赔已沿首次裁定核定。后续申诉减费不再算成免赔额度。
    waiverReduction: item.interests.find(interest => interest.kind === "liability_reduction")?.amount ?? null,
    gaps: [...item.gaps] }));
  const result = { orderId, caseId, currency, amountScope: "order" as const, losses, events, pending,
    source: facts.source, consistency: facts.consistency, coverage: facts.coverage,
    rental: facts.rentalCash.coverage === "available" && !incomplete("rental") ? { collected: facts.rentalCash.collected,
      refunded: facts.rentalCash.refunded, netReceived: facts.rentalCash.netReceived } : null,
    deposit: facts.deposit.coverage === "available" && !incomplete("deposit") ? { collected: facts.deposit.collected,
      captured: facts.deposit.captured, refunded: facts.deposit.refunded, balance: facts.deposit.balance,
      captureRefunded: facts.deposit.captureRefunded ?? 0 } : null,
    preauthorization: facts.preauthorization.coverage === "available" && !incomplete("preauthorization")
      ? { frozen: facts.preauthorization.frozen, captured: facts.preauthorization.captured,
        released: facts.preauthorization.released, balance: facts.preauthorization.balance } : null,
    gaps: unique([...gaps, ...events.flatMap(row => row.gaps)]) };
  if (requestFingerprint([getRentalHumanRequestIdentity(), getRequestLocationIds()]) !== binding)
    throw new ForbiddenException("案件资金读取期间身份或地点范围已变化");
  // 可核摘要采用原修订及原时间，查询观察时钟不参与原件版本。
  const sourceVersion = requestFingerprint([scope, facts.sourceOrderUpdatedAt, result,
    facts.offlineRegistrations, dispositions.map(row => [row.id, row.action, row.fundingEventId, row.sourceEventId,
      row.amount, row.idempotencyKey, row.paymentMethod, row.hasEvidence, instant(row.createdAt)]),
    payments.map(row => [row.id, row.status, row.instrument, row.provider, row.method, row.currency, amount(row.amount),
      row.externalTransactionId, row.paidAt && instant(row.paidAt), instant(row.updatedAt)]),
    refunds.map(row => [row.id, row.paymentIntentId, row.revision, row.status, row.provider, row.method, row.currency,
      amount(row.amount), row.externalRefundId, row.succeededAt && instant(row.succeededAt), row.fundedAt && instant(row.fundedAt),
      instant(row.updatedAt)])]);
  return { customer: { ...result, sourceVersion }, sourceOrderUpdatedAt: facts.sourceOrderUpdatedAt };
}
