/** 仅从实收成本的原支出及原退款事件取款项。冲回占用原款余额，不能用作采购退款凭证。 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { sqltag as sql } from "@prisma/client/runtime/library";
import { isDeepStrictEqual } from "node:util";
import { assetPeriodCommand, type AssetPeriodTarget } from "./asset-accounting-period";
import { assetMonth, type Payment } from "./asset-accounting-ledger";
import { paymentOf, type PeriodEvent } from "./asset-accounting-statement";
import type { PurchaseRefund, PurchaseReturnClaim } from "./asset-purchase-returns";
import { isValidTimeZone } from "./business-day";
import type { RentalCoreFactTransaction as Tx } from "./core-fact-storage";
import { sumMoney } from "./money";
import type { RentalAssetOperatingProfileRepository } from "./postgres-asset-operating-profile";
import { requestFingerprint } from "./postgres-idempotency";
import type { RentalOperatingLotRepository } from "./postgres-operating-lots";
import type { PurchaseSource } from "./postgres-purchase-return-source";
import { returnHistory, verifyReturnFact } from "./postgres-purchase-return-storage";
import type { RentalReceiptCostRepository } from "./postgres-receipt-costs";
import { invalidReturn } from "./purchase-return-policy";
import { ReceiptCostRecord } from "./receipt-costs";

export interface PurchasePaymentReads<T extends Tx> {
  profiles: RentalAssetOperatingProfileRepository<T>;
  lots: RentalOperatingLotRepository<T>;
  costs: RentalReceiptCostRepository<T>;
}
type PaymentRow = Pick<PeriodEvent, "id" | "revision" | "recordedBy"> & { kind: AssetPeriodTarget["kind"]; targetId: string;
  operationId: string; action: string; month: string; paymentLine: string; recordedAt: Date; cost: unknown;
  body: { event: PeriodEvent; fingerprint: string } };
type VerifiedPayment = Payment & { targetId: string; revision: number; zone: string };

export async function refundTarget(tx: Tx, tenantId: string, workspaceId: string, refundId: string) {
  const rows = await tx.$queryRaw<Array<AssetPeriodTarget & { claimId: string }>>(sql`
    SELECT c.id AS "claimId", e.kind, e."targetId" AS id FROM rental_asset_accounting_events e
    JOIN rental_asset_acquisition_claims c ON c."tenantId"=e."tenantId" AND c."workspaceId"=e."workspaceId"
      AND c.id=e.body#>>'{event,input,source,id}'
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.id=${refundId} AND e.action='refund'
      AND e.body#>>'{event,input,source,kind}'='receipt'`);
  return rows[0];
}

async function verifiedPayments(tx: Tx, source: PurchaseSource, currentCost: ReceiptCostRecord | null) {
  const { record: { tenantId, workspaceId, fields }, claim } = source;
  const kind = claim.source.assetId ? "asset" : "lot";
  const rows = await tx.$queryRaw<PaymentRow[]>(sql`SELECT e.*, c.body->'after' AS cost FROM rental_asset_accounting_events e
    LEFT JOIN rental_receipt_cost_events c ON c."tenantId"=e."tenantId" AND c."workspaceId"=e."workspaceId"
      AND c.id=${claim.id} AND c.revision::text=e.body#>>'{event,input,source,revision}' AND c.body->>'action' IN ('confirm','correct')
    WHERE e."tenantId"=${tenantId} AND e."workspaceId"=${workspaceId} AND e.action IN ('spend','refund','reverse')
      AND e.body#>>'{event,input,source,kind}'='receipt' AND e.body#>>'{event,input,source,id}'=${claim.id}
    ORDER BY e."recordedAt",e."targetId",e.revision`);
  const keys = rows.map(row => requestFingerprint([workspaceId, row.recordedBy, row.operationId]));
  const receipts = rows.length ? await tx.$queryRaw<{ key: string; requestHash: string; response: unknown }[]>(sql`
    SELECT "idempotencyKey" AS key,"requestHash",response FROM rental_order_idempotency_records
    WHERE "tenantId"=${tenantId} AND "workspaceId"=${workspaceId} AND "orderId" IS NULL AND action='asset_period.command'
      AND status='succeeded' AND "idempotencyKey" IN (SELECT jsonb_array_elements_text(CAST(${JSON.stringify(keys)} AS JSONB)))`) : [];
  if (receipts.length !== rows.length) throw invalidReturn();
  const byKey = new Map(receipts.map(row => [row.key, row]));
  const result: VerifiedPayment[] = [];
  for (const [index, row] of rows.entries()) {
    const { id, operationId, recordedBy: actorId, targetId, revision, action } = row;
    const event = row.body?.event, target = { kind, id: targetId };
    const original = byKey.get(keys[index]);
    const receipt = { target, action, operationId, status: "committed", revision, eventId: id };
    if (!event || !assetPeriodCommand.safeParse(event.input).success || row.kind !== kind || event.currency !== fields.currency
      || event.id !== id || event.recordedBy !== actorId || event.recordedAt !== row.recordedAt.toISOString() || event.revision !== revision
      || event.input.action !== action || event.input.operationId !== operationId || event.input.month !== row.month
      || row.body.fingerprint !== requestFingerprint({ tenantId, workspaceId, target, event })
      || !original || original.requestHash !== requestFingerprint({ tenantId, workspaceId, actorId, target, input: event.input })
      || !isDeepStrictEqual(original.response, { tenantId, workspaceId, actorId, receipt })) throw invalidReturn();
    const payment = paymentOf(event);
    if (!payment || payment.source.kind !== "receipt" || payment.source.id !== claim.id
      || row.paymentLine !== payment.reference || !isValidTimeZone(event.zone)
      || !Number.isFinite(Date.parse(payment.occurredAt)) || Date.parse(payment.occurredAt) > row.recordedAt.getTime()
      || assetMonth(payment.occurredAt, event.zone) !== row.month) throw invalidReturn();
    const parsed = ReceiptCostRecord.safeParse(row.cost);
    if (!parsed.success) throw invalidReturn();
    const cost = parsed.data;
    if (cost.status !== "confirmed" || cost.recordedAt > event.recordedAt || cost.tenantId !== tenantId || cost.workspaceId !== workspaceId
      || cost.id !== claim.id || cost.revision !== payment.source.revision || cost.source.acquisitionId !== source.record.id
      || cost.source.lineId !== claim.lineId || cost.source.receiptId !== claim.source.id || cost.source.assetId !== claim.source.assetId
      || cost.source.receiptType !== claim.source.type || cost.source.receivedAt !== claim.source.recordedAt
      || currentCost && (currentCost.revision < cost.revision || !isDeepStrictEqual(currentCost.source, cost.source)
        || currentCost.revision === cost.revision && !isDeepStrictEqual(currentCost, cost))
      || cost.source.unit !== source.line.unit || cost.source.groupId !== source.line.itemGroupId || cost.source.locationId !== source.line.locationId
      || cost.source.quantity !== claim.quantity || cost.source.currency !== fields.currency || !Array.isArray(event.sourceRevisions)
      || payment.action === "spend" && (!event.sourceRevisions.includes(requestFingerprint(cost))
        || !cost.fields.allocations.some(part => part.classification === payment.source.classification && part.amount >= payment.amount))) throw invalidReturn();
    const acquired = await source.revision(cost.source.acquisitionRevision);
    if (Date.parse(acquired) > Date.parse(cost.recordedAt)) throw invalidReturn();
    result.push({ ...payment, targetId, revision, zone: event.zone });
  }
  return result;
}

/** 按退款办理时的目标核实原付款所占份额。同一祖先拆后再并仍只计算原付款一次。 */
async function verifyTargets<T extends Tx>(tx: T, source: PurchaseSource, reads: PurchasePaymentReads<T>,
  payments: VerifiedPayment[], receiptOnly: boolean) {
  const { record: { tenantId, fields }, claim } = source;
  const inherited = new Map<string, Payment[]>();
  if (!payments.length) return inherited;
  const receipt = (client: T, id: string) => reads.costs.confirmedSource(client, tenantId, id);
  if (claim.source.assetId) {
    if (payments.some(item => item.targetId !== claim.source.assetId)) throw invalidReturn();
    const { member } = await reads.profiles.accountingSource(tx, tenantId, claim.source.assetId, false);
    if (member.itemGroupId !== source.line.itemGroupId) throw invalidReturn();
  } else {
    for (const targetId of new Set(payments.map(item => item.targetId))) {
      const lot = await reads.lots.rentSource(tx, tenantId, targetId, false, false);
      if (lot.locationId !== source.line.locationId || lot.itemGroupId !== source.line.itemGroupId || lot.unit !== source.line.unit
        || lot.currency !== fields.currency) throw invalidReturn();
      const local = payments.filter(item => item.targetId === targetId);
      if (local.some(item => item.recordedAt < lot.recordedAt || lot.effectiveTo && item.recordedAt > lot.effectiveTo)) throw invalidReturn();
      if (receiptOnly) continue;
      const basis = await reads.lots.costs(tenantId, targetId, lot.revision, receipt, tx);
      if (!basis.rows.some(row => row.acquisitionId === source.record.id && row.claimId === claim.id)) throw invalidReturn();
      const part = await reads.lots.accountingHandover(tx, tenantId, basis, local[0].zone, false, receipt);
      if (part.gaps.has("lot_payment_unassigned") || part.gaps.has("lot_history_pending"))
        throw new ConflictException("实付在拆并批次中的承接份额待核，请先核对原经营凭证");
      inherited.set(targetId, part.inheritedPayments);
    }
  }
  return inherited;
}

function refundFacts(source: PurchaseSource, payments: VerifiedPayment[], inherited: Map<string, Payment[]>, receiptOnly: boolean) {
  const spends = new Map(payments.filter(item => item.action === "spend").map(item => [item.id, item]));
  const available = new Map<string, number>(), remaining = new Map<string, number>();
  const result = new Map<string, PurchaseRefund>();
  for (const payment of payments) {
    if (payment.action === "spend") continue;
    const original = payment.originalId && spends.get(payment.originalId);
    if (!original || original.recordedAt > payment.recordedAt || original.zone !== payment.zone
      || original.targetId === payment.targetId && original.revision >= payment.revision
      || !isDeepStrictEqual(original.source, payment.source) || Date.parse(original.occurredAt) > Date.parse(payment.occurredAt)) throw invalidReturn();
    const left = sumMoney([remaining.get(original.id) ?? original.amount, -payment.amount]);
    if (left < 0) throw invalidReturn();
    remaining.set(original.id, left);
    const key = JSON.stringify([payment.targetId, original.id]);
    if (!receiptOnly && !available.has(key)) {
      const transfers = inherited.get(payment.targetId) ?? [];
      const share = payment.targetId === original.targetId ? original : transfers.find(item => item.id === original.id && item.action === "spend");
      if (!share || !isDeepStrictEqual(share.source, original.source)) throw invalidReturn();
      available.set(key, sumMoney([share.amount, ...transfers.filter(item => item.originalId === original.id).map(item => -item.amount)]));
    }
    if (!receiptOnly) {
      const after = sumMoney([available.get(key)!, -payment.amount]);
      if (after < 0 || payment.action === "reverse" && after !== 0) throw invalidReturn();
      available.set(key, after);
    }
    if (payment.action === "refund") result.set(payment.id, {
      refundId: payment.id, refundRevision: payment.revision, originalId: original.id, originalRevision: original.revision,
      kind: source.claim.source.assetId ? "asset" : "lot", targetId: payment.targetId, originalTargetId: original.targetId,
      costRevision: original.source.revision, classification: payment.source.classification, currency: source.record.fields.currency,
      originalAmount: original.amount, originalReference: original.reference, paidAt: original.occurredAt,
      amount: payment.amount, reference: payment.reference, occurredAt: payment.occurredAt, recordedAt: payment.recordedAt
    });
  }
  return result;
}

export function matchesReturn(handovers: PurchaseReturnClaim["handovers"], refund: PurchaseRefund, returnId: string | null) {
  return returnId === null || handovers.entries.some(row => row.id === returnId && row.handover.kind === refund.kind
    && row.handover.targetId === refund.targetId);
}

export async function purchaseRefunds<T extends Tx>(tx: T, source: PurchaseSource, reads: PurchasePaymentReads<T>,
  handovers: PurchaseReturnClaim["handovers"], canLink: boolean, receiptOnly: boolean) {
  const { record: { tenantId, fields }, claim } = source;
  // 原成本对象先核权。没有确认成本的实物仍能退货，不能将缺少凭据显示成已核零元。
  const cost = receiptOnly ? null : await reads.costs.confirmedSource(tx, tenantId, claim.id);
  if (receiptOnly) await reads.costs.assertRefundReceiptScope(tx, tenantId, claim.id);
  const history = await returnHistory(tx, source, "refund");
  const payments = await verifiedPayments(tx, source, cost);
  if (!receiptOnly && !cost) {
    if (history.length || payments.length) throw invalidReturn();
    return null;
  }
  const shares = await verifyTargets(tx, source, reads, payments, receiptOnly);
  const facts = refundFacts(source, payments, shares, receiptOnly);
  const entries = history.map(row => {
    const { input, entry } = row;
    const refund = facts.get(input.refundId);
    if (!refund || refund.originalId !== input.originalId || refund.refundRevision !== input.refundRevision
      || entry.recordedAt < refund.recordedAt || !matchesReturn(handovers, refund, input.returnId)) throw invalidReturn();
    verifyReturnFact(row, refund);
    facts.delete(input.refundId);
    return { ...entry, refund, returnId: input.returnId };
  });
  return { revision: history.length, canLink, entries, options: [...facts.values()], currency: fields.currency,
    linkedAmount: sumMoney(entries.map(item => item.refund.amount)) };
}
