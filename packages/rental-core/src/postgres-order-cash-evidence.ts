/** 原客户收退凭据的内部证据层。调用方先核原订单和财务范围，原款关系只沿支付、登记及处置原件读取。 */
import { ConflictException } from "@nestjs/common";
import { Decimal, sqltag as sql } from "@prisma/client/runtime/library";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import type { OrderFundingCashSource } from "./confirmed-rent-cash";
import type { InsuranceClaimCustomerFunds } from "./insurance-claim";
import { RENTAL_CURRENCY_CODES, RENTAL_OFFLINE_PAYMENT_METHOD_CODES } from "./contracts";
import { offlineDepositReceipts } from "./offline-deposit-receipts";
import { roundMoney, sumMoney } from "./money";

type Tx = Pick<RentalCoreFactTransaction, "$queryRaw">;
export type OrderCashScope = { tenantId: string; workspaceId: string; orderId: string };
type Projection = InsuranceClaimCustomerFunds["events"][number];
type FundingEvent = { id: string; instrument: string; action: string; amount: unknown; provider: string;
  paymentMethod: string | null; idempotencyKey: string; at: Date; createdAt: Date };
type Payment = { id: string; instrument: string; provider: string; method: string; amount: unknown; currency: string;
  status: string; externalTransactionId: string | null; paidAt: Date | null; createdAt: Date; updatedAt: Date };
type Refund = { id: string; paymentIntentId: string; provider: string; method: string; amount: unknown; currency: string;
  status: string; revision: number; externalRefundId: string | null; succeededAt: Date | null; fundedAt: Date | null;
  createdAt: Date; updatedAt: Date };
type Registration = { id: string; instrument: string; amount: unknown; status: string; confirmedAt: Date | null;
  confirmedBy: string | null; fundingEventId: string | null; paymentMethod: string; evidenceFileAssetId: string | null };
type Disposition = { id: string; action: string; fundingEventId: string | null; sourceEventId: string | null;
  amount: unknown; idempotencyKey: string | null; paymentMethod: string | null; hasEvidence: boolean; createdAt: Date };
const invalid = () => new ConflictException("原客户资金、收退凭据或原款关系待核");
export const cashEvidenceTime = (value: Date) => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw invalid();
  return value.toISOString();
};
export const cashEvidenceAmount = (value: unknown) => {
  if (typeof value !== "number" && !Decimal.isDecimal(value)) throw invalid();
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 9999999999.99 || roundMoney(number) !== number) throw invalid();
  return number;
};

export async function readOrderCashEvidence(tx: Tx, scope: OrderCashScope,
  facts: Pick<OrderFundingCashSource, "currency" | "events">) {
  const { tenantId, workspaceId, orderId } = scope;
  const currency = RENTAL_CURRENCY_CODES.find(value => value === facts.currency);
  if (!currency) throw invalid();
  const [raw, payments, refunds, registrations, dispositions] = await Promise.all([
    tx.$queryRaw<FundingEvent[]>(sql`SELECT id,instrument,action,amount,provider,"paymentMethod","idempotencyKey",at,"createdAt"
      FROM rental_funding_events WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
      ORDER BY at,id LIMIT 201`),
    tx.$queryRaw<Payment[]>(sql`SELECT id,instrument,provider,method,amount,currency,status,"externalTransactionId","paidAt","createdAt","updatedAt"
      FROM rental_payment_intents WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
      ORDER BY "createdAt",id LIMIT 201`),
    tx.$queryRaw<Refund[]>(sql`SELECT id,"paymentIntentId",provider,method,amount,currency,status,revision,"externalRefundId",
      "succeededAt","fundedAt","createdAt","updatedAt" FROM rental_payment_refunds
      WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId} ORDER BY "createdAt",id LIMIT 201`),
    tx.$queryRaw<Registration[]>(sql`SELECT id,instrument,amount,status,"confirmedAt","confirmedBy","fundingEventId","paymentMethod","evidenceFileAssetId"
      FROM rental_offline_payment_registrations WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId"=${orderId}
      ORDER BY "registeredAt",id LIMIT 201`),
    tx.$queryRaw<Disposition[]>(sql`SELECT id,action,"createdAt",detail->>'fundingEventId' AS "fundingEventId",
      detail#>>'{request,sourceEventId}' AS "sourceEventId",detail#>'{request,amount}' AS amount,
      detail#>>'{request,idempotencyKey}' AS "idempotencyKey",detail#>>'{request,paymentMethod}' AS "paymentMethod",
      NULLIF(detail#>>'{request,evidenceFileAssetId}','') IS NOT NULL AS "hasEvidence"
      FROM "OperationLog" WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "rentalOrderId"=${orderId}
      AND action IN ('deposit.offline.refund','deposit.offline.capture','deposit.offline.capture_refund','rental.offline.refund') ORDER BY "createdAt",id LIMIT 201`)
  ]);
  if ([raw, payments, refunds, registrations, dispositions].some(rows => rows.length > 200) || raw.length !== facts.events.length)
    throw new ConflictException("原资金勾稽超过完整读取上限或读取期间已变化");
  const eventsById = new Map(raw.map(row => [row.id, row]));
  const paymentById = new Map(payments.map(row => [row.id, row]));
  const refundById = new Map(refunds.map(row => [row.id, row]));
  const confirmed = registrations.filter(row => row.fundingEventId !== null);
  const registered = new Map(confirmed.map(row => [row.fundingEventId, row]));
  if (eventsById.size !== raw.length || new Set(facts.events.map(row => row.id)).size !== raw.length
    || registered.size !== confirmed.length) throw invalid();
  const byKey = new Map(raw.map(row => [JSON.stringify([row.instrument,row.action,row.idempotencyKey]), row]));
  const disposed = new Map<string, Disposition[]>();
  for (const row of dispositions) {
    if (!row.fundingEventId || !eventsById.has(row.fundingEventId)) throw invalid();
    const list = disposed.get(row.fundingEventId) ?? [];
    list.push(row); disposed.set(row.fundingEventId, list);
  }
  const events: Projection[] = facts.events.map(original => {
    const row = eventsById.get(original.id);
    const providers = original as typeof original & { recordedProvider?: string; accountingProvider?: string };
    if (!row || row.instrument !== original.instrument || row.action !== original.action || cashEvidenceAmount(row.amount) !== original.amount
      || cashEvidenceTime(row.at) !== original.at || providers.recordedProvider !== undefined && providers.recordedProvider !== row.provider
      || !["rental", "deposit", "preauthorization"].includes(original.instrument)
      || !["initiate", "append", "capture", "refund", "capture_refund", "release", "fail"].includes(original.action)
      || original.action === "capture_refund" && (row.instrument !== "deposit" || row.provider !== "offline")
      || !["original_recorded_funds", "simulation_or_unverified_not_real_funds"].includes(original.accounting)
      || providers.accountingProvider !== undefined && providers.accountingProvider !== row.provider
        && !(row.provider === "mock" && providers.accountingProvider === "offline")) throw invalid();
    const gaps: string[] = [], event: Projection = { id: row.id, instrument: original.instrument as Projection["instrument"],
      action: original.action as Projection["action"], amount: original.amount, currency,
      occurredAt: original.at, recordedAt: cashEvidenceTime(row.createdAt), originalEventId: null,
      accounting: original.accounting as Projection["accounting"], receipt: null, amountScope: "order", gaps };
    if (row.action === "fail") return event;
    if (original.accounting !== "original_recorded_funds") { gaps.push("funds_unverified"); return event; }
    const offline = row.provider === "offline" || row.provider === "mock";
    if (row.action === "initiate" || row.action === "append") {
      if (offline) {
        const receipt = registered.get(row.id);
        if (receipt?.status === "confirmed" && receipt.confirmedAt && receipt.confirmedBy
          && cashEvidenceAmount(receipt.amount) === event.amount && receipt.instrument === row.instrument
          && row.idempotencyKey === "staff-offline:" + receipt.id)
          event.receipt = { kind: "offline_registration", id: receipt.id, originalId: null, revision: null, status: receipt.status };
      } else {
        const payment = paymentById.get(row.idempotencyKey.slice("payment:".length));
        if (row.idempotencyKey.startsWith("payment:") && payment?.status === "paid" && payment.paidAt
          && payment.externalTransactionId && payment.instrument === row.instrument && payment.provider === row.provider
          && payment.currency === facts.currency && cashEvidenceAmount(payment.amount) === event.amount)
          event.receipt = { kind: "online_payment", id: payment.id, originalId: null, revision: null, status: payment.status };
      }
    } else if (row.action === "capture_refund") {
      // 抵扣实退引用抵扣而非收押。等全部原件可见后再一起验，不能靠同毫秒流水排序。
      return event;
    } else if (offline) {
      const logs = disposed.get(row.id) ?? [], log = logs.length === 1 ? logs[0] : undefined;
      const source = log?.sourceEventId ? eventsById.get(log.sourceEventId) : undefined;
      const receipt = source ? registered.get(source.id) : undefined;
      if (log?.hasEvidence && source && receipt?.status === "confirmed" && receipt.confirmedAt && receipt.confirmedBy
        && source.instrument === row.instrument && ["initiate", "append"].includes(source.action)
        && ["offline", "mock"].includes(source.provider) && source.idempotencyKey === "staff-offline:" + receipt.id
        && cashEvidenceAmount(source.amount) === cashEvidenceAmount(receipt.amount) && receipt.instrument === source.instrument
        && log.action === row.instrument + ".offline." + row.action && log.idempotencyKey === row.idempotencyKey
        && cashEvidenceAmount(log.amount) === event.amount && (row.action !== "refund" || log.paymentMethod === row.paymentMethod
          && source.paymentMethod === row.paymentMethod)) {
        event.originalEventId = source.id;
        event.receipt = { kind: "offline_disposition", id: log.id, originalId: receipt.id, revision: null, status: "recorded" };
      }
    } else if (row.action === "refund") {
      const refund = refundById.get(row.idempotencyKey.slice("payment-refund:".length));
      const payment = refund && paymentById.get(refund.paymentIntentId);
      const source = payment && ["initiate", "append"].flatMap(action => {
        const item = byKey.get(JSON.stringify([row.instrument,action,"payment:" + payment.id]));
        return item ? [item] : [];
      });
      if (row.idempotencyKey.startsWith("payment-refund:") && refund?.status === "succeeded" && refund.fundedAt
        && refund.succeededAt && refund.externalRefundId && payment?.status === "paid" && payment.externalTransactionId
        && payment.paidAt && source?.length === 1 && payment.instrument === row.instrument
        && refund.currency === facts.currency && payment.currency === facts.currency
        && refund.provider === row.provider && payment.provider === row.provider && refund.method === payment.method
        && cashEvidenceAmount(refund.amount) === event.amount && cashEvidenceAmount(payment.amount) === cashEvidenceAmount(source[0].amount)) {
        event.originalEventId = source[0].id;
        event.receipt = { kind: "online_refund", id: refund.id, originalId: payment.id, revision: refund.revision, status: refund.status };
      }
    }
    if (!event.receipt) gaps.push("funding_receipt_unverified");
    return event;
  });
  const returns = events.filter(event => event.action === "capture_refund");
  if (returns.length) {
    const logs = await tx.$queryRaw<Array<{ action: string; detail: unknown }>>(sql`SELECT action,
      jsonb_build_object('fundingEventId', detail->'fundingEventId','request',detail->'request') AS detail
      FROM "OperationLog" WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "rentalOrderId"=${orderId}
      AND action IN ('deposit.offline.refund','deposit.offline.capture','deposit.offline.capture_refund') LIMIT 201`);
    const deposits = events.filter(event => event.instrument === "deposit" && event.accounting === "original_recorded_funds");
    const book = offlineDepositReceipts(deposits.map(event => {
      const row = eventsById.get(event.id)!;
      // 历史 mock 须有原确认登记。其他渠道不得当作线下实收或处置。
      const provider = row.provider === "offline" || row.provider === "mock" && event.receipt?.kind === "offline_registration"
        ? "offline" as const : "mock" as const;
      return { ...event, provider, at: row.at, idempotencyKey: row.idempotencyKey,
        paymentMethod: RENTAL_OFFLINE_PAYMENT_METHOD_CODES.find(value => value === row.paymentMethod) };
    }), registrations.filter(row => row.instrument === "deposit" && row.status === "confirmed"), logs);
    for (const event of returns) {
      const original = book?.refunds.get(event.id), audits = disposed.get(event.id);
      const captures = original && disposed.get(original.captureEventId);
      if (original && audits?.length === 1 && captures?.length === 1) {
        event.originalEventId = original.captureEventId;
        event.receipt = { kind: "offline_disposition", id: audits[0].id, originalId: captures[0].id, revision: null, status: "recorded" };
      } else event.gaps.push("funding_receipt_unverified");
    }
  }
  const receipts = new Map<string, Projection[]>();
  for (const event of events) if (event.receipt) {
    const key = JSON.stringify([event.receipt.kind,event.receipt.id]), uses = receipts.get(key) ?? [];
    uses.push(event); receipts.set(key, uses);
  }
  for (const uses of receipts.values()) if (uses.length > 1) uses.forEach(event => event.gaps.push("receipt_reused"));
  const projected = new Map(events.map(row => [row.id, row])), used = new Map<string, Projection[]>();
  for (const event of events) if (event.originalEventId) {
    const source = projected.get(event.originalEventId);
    if (!source?.receipt || source.gaps.length || Date.parse(source.occurredAt) > Date.parse(event.occurredAt))
      event.gaps.push("original_receipt_unverified");
    const list = used.get(event.originalEventId) ?? [];
    list.push(event); used.set(event.originalEventId, list);
  }
  for (const [id, rows] of used) if (sumMoney(rows.map(row => row.amount)) > projected.get(id)!.amount)
    rows.forEach(row => row.gaps.push("original_receipt_overdrawn"));
  // 先核完收押的原款占用和抵扣身份，再让实退沿该抵扣分到同一损失。
  for (const event of returns) if (event.originalEventId && projected.get(event.originalEventId)?.gaps.length
    && !event.gaps.includes("original_receipt_unverified")) event.gaps.push("original_receipt_unverified");
  return { events, payments, refunds, dispositions, receipts };
}
