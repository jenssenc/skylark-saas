/** 分款只引用当前已核原交易。稳定原款身份独立于案件、保单视图和后续观察修订，原款仍归原资金域。 */
import { ConflictException } from "@nestjs/common";
import { z } from "zod";
import { claimFundLink, claimFundReference, type InsuranceClaimCustomerFunds, type InsuranceClaimFundLine } from "./insurance-claim";
import { insuranceHash, insuranceTime } from "./rental-insurance";
import { insuranceCompareTime } from "./rental-insurance-policy";
import { paymentIdentity } from "./insurance-claim-evidence";
import { claimPaymentEvidence, type ClaimIdentity, type ClaimLedger } from "./postgres-insurance-claims";
import { requestFingerprint as hash } from "./postgres-idempotency";

const common = { key: insuranceHash, identity: insuranceHash, amount: claimFundLink.shape.unrelatedAmount,
  currency: claimFundLink.shape.currency, occurredAt: insuranceTime,
  instrument: z.enum(["insurance", "rental", "deposit"]), beneficiary: z.enum(["tenant", "order_customer", "repairer"]) };
export const claimFundSource = z.object({ ...common, reference: claimFundReference,
  direction: z.enum(["payment", "recovery", "receipt", "refund", "capture"]),
  original: z.object({ ...common, direction: z.enum(["payment", "receipt", "capture"]) }).strict().nullable()
}).strict();
export type ClaimFundSource = z.infer<typeof claimFundSource>;
export const claimFundRoot = (source: ClaimFundSource) => source.original?.key ?? source.key;
const invalid = () => new ConflictException("原收退、受益方或资金引用无法核对，请先读取当前原件");

export function insuranceClaimFundEvidence(scope: ClaimIdentity, line: InsuranceClaimFundLine, ledger: ClaimLedger,
  customer: InsuranceClaimCustomerFunds | null): ClaimFundSource {
  if (!line.verified) throw invalid();
  const reference = line.reference;
  let source: ClaimFundSource;
  if (reference.kind === "insurance_transaction") {
    if (reference.insuranceId !== scope.insuranceId) throw invalid();
    const { payment, request } = claimPaymentEvidence(ledger, null, reference.transactionId, reference.version);
    if (!ledger.verified.has(payment.transactionId) || ledger.paymentConflicts.has(payment.transactionId)
      || payment.originalTransactionId && ledger.paymentConflicts.has(payment.originalTransactionId)) throw invalid();
    const fact = (row: typeof payment) => {
      const key = hash(["insurance_transaction", paymentIdentity(request, row.transactionId)]);
      return { key, identity: hash([key, row]), amount: row.amount, currency: row.currency, occurredAt: row.occurredAt,
        instrument: "insurance" as const, beneficiary: row.beneficiary };
    };
    const original = payment.originalTransactionId && ledger.payments.get(payment.originalTransactionId);
    if (payment.direction === "recovery" && (!original || original.direction !== "payment"
      || !ledger.verified.has(original.transactionId) || original.currency !== payment.currency
      || original.beneficiary !== payment.beneficiary || original.recipientId !== payment.recipientId)) throw invalid();
    source = { ...fact(payment), reference, direction: payment.direction,
      original: original ? { ...fact(original), direction: "payment" } : null };
  } else return customerClaimFundEvidence(scope, line, customer);
  return checkedSource(line, source);
}

/** 普通案件直接核同单原客户资金，不借保险记录取得身份或额度。 */
export function customerClaimFundEvidence(scope: Pick<ClaimIdentity, "orderId" | "caseId">, line: InsuranceClaimFundLine,
  customer: InsuranceClaimCustomerFunds | null): ClaimFundSource {
  if (!line.verified || line.reference.kind !== "customer_funding_event") throw invalid();
  const reference = line.reference;
  const event = customer?.events.find(row => row.id === reference.eventId);
  if (!event || !customer || customer.orderId !== scope.orderId || customer.caseId !== scope.caseId
    || reference.version !== hash(event) || event.accounting !== "original_recorded_funds" || !event.receipt || event.gaps.length) throw invalid();
  const fact = (row: typeof event) => customerFundingFact(scope.orderId, row);
  const returnedCapture = event.instrument === "deposit" && event.action === "capture_refund";
  const refund = returnedCapture || event.instrument === "rental" && event.action === "refund";
  const receipt = event.instrument === "rental" && (event.action === "initiate" || event.action === "append");
  const capture = event.instrument === "deposit" && event.action === "capture";
  const original = refund && customer.events.find(row => row.id === event.originalEventId);
  if (!refund && !receipt && !capture || refund && (!original || original.instrument !== event.instrument
    || (returnedCapture ? original.action !== "capture" : original.action !== "initiate" && original.action !== "append")
    || !original.receipt || original.gaps.length
    || original.accounting !== "original_recorded_funds" || original.currency !== event.currency)) throw invalid();
  const source = claimFundSource.parse({ ...fact(event), reference, beneficiary: refund ? "order_customer" : "tenant",
    direction: refund ? "refund" : capture ? "capture" : "receipt",
    original: original ? { ...fact(original), direction: returnedCapture ? "capture" : "receipt" } : null });
  return checkedSource(line, source);
}

/** 原客户款的稳定身份也用于租金与损失间守恒，保持既有原分款指纹。 */
export function customerFundingFact(orderId: string, row: InsuranceClaimCustomerFunds["events"][number]) {
  const key = hash(["customer_funding_event", orderId, row.id]);
  return { key, identity: hash([key, row.instrument, row.action, row.amount, row.currency, row.occurredAt,
    row.recordedAt, row.originalEventId, row.receipt]), amount: row.amount, currency: row.currency,
    occurredAt: row.occurredAt, instrument: row.instrument, beneficiary: "tenant" as const };
}

function checkedSource(line: InsuranceClaimFundLine, source: ClaimFundSource): ClaimFundSource {
  if (source.amount !== line.amount || source.currency !== line.currency || source.occurredAt !== line.occurredAt
    || source.beneficiary !== line.beneficiary || source.direction !== line.direction || source.instrument !== line.instrument
    || (source.direction === "refund" || source.direction === "recovery") !== (source.original !== null)
    || source.original && !(insuranceCompareTime(source.original.occurredAt, source.occurredAt) <= 0)) throw invalid();
  return claimFundSource.parse(source);
}
