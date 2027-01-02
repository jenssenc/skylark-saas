/** 原单租金现金占用的内部证据。复用冻结行及原调节投影，核款方只消费逐笔占用和版本。 */
import { ConflictException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { z } from "zod";
import { sqltag as sql } from "@prisma/client/runtime/library";
import type { Prisma } from "@prisma/client";
import type { RentalCoreFactTransaction } from "./core-fact-storage";
import { RENTAL_CURRENCY_CODES } from "./contracts";
import type { ConfirmedRentCash, OrderFundingCashSource, RentCashOrder } from "./confirmed-rent-cash";
import { RentConfirmationSourceInvalid } from "./asset-accounting-rent-source";
import { readOrderCashEvidence, cashEvidenceAmount } from "./postgres-order-cash-evidence";
import { readRentCashBases } from "./postgres-rent-cash-basis";
import { originalRentCashSnapshot, readConfirmedRent, readRentCashEntries } from "./postgres-rent-cash-source";
import { requestFingerprint as hash } from "./postgres-idempotency";
import { sumMoney } from "./money";

type Tx = RentalCoreFactTransaction;
type Scope = { tenantId: string; workspaceId: string; orderId: string };
export type ReadRentOccupationFunding<TTransaction extends Tx> = (tenantId: string, workspaceId: string, orderId: string, tx: TTransaction)
  => Promise<OrderFundingCashSource>;
export type RentCashOccupation = Scope & {
  currency: string;
  assigned: Map<string, number> | null;
  events: Awaited<ReturnType<typeof readOrderCashEvidence>>["events"];
  version: string;
};
export type RentCashOccupationReader = (tx: Prisma.TransactionClient) => Promise<RentCashOccupation>;

const chargeLines = z.array(z.object({ code: z.string(), type: z.string(), amount: z.number().finite(),
  originalOrderLineId: z.string().optional() })).max(200);
const feeReviews = z.array(z.object({ type: z.string(), status: z.string(), sourceId: z.string().optional(),
  decidedAmount: z.number().finite().optional() })).max(200);
const pending = () => new ConflictException("原租金现金占用依据待核，不能将未知余额分配给损失");

/** 自动归属、人工归属及撤销共用原算法。缺少完整调节依据时返回未知，不产生零占用。 */
export function rentCashOccupation(scope: Scope, currency: string, cash: ConfirmedRentCash,
  events: RentCashOccupation["events"], basis: unknown): RentCashOccupation {
  const assigned = cash.status === "attributed" ? new Map(cash.sources.filter(event => !event.origin).map(event => [event.id, event.amount]))
    : cash.reconciliation ? new Map(cash.reconciliation.events.filter(event => !event.origin)
      .map(event => [event.id, sumMoney([event.amount, -event.remaining])])) : null;
  if (assigned) {
    const byId = new Map(events.map(event => [event.id, event]));
    for (const event of cash.sources) {
      if (event.origin) continue;
      const original = byId.get(event.id);
      if (!original || original.instrument !== "rental" || original.action !== event.action
        || original.currency !== currency || original.amount !== event.amount || original.occurredAt !== event.at
        || original.accounting !== "original_recorded_funds") throw pending();
    }
    for (const event of events) if (event.instrument === "rental" && event.accounting === "original_recorded_funds"
      && ["initiate", "append", "refund"].includes(event.action) && !assigned.has(event.id)) throw pending();
  }
  return { ...scope, currency, assigned, events, version: hash([scope, currency, basis, events,
    assigned ? [...assigned].sort(([a], [b]) => a.localeCompare(b)) : null]) };
}

/** readFunding 须为正式原订单财务读口。此层读取冻结证据，不向调用者返回资产、客户或费用正文。 */
export async function readRentCashOccupation<TTransaction extends Tx>(tx: TTransaction, scope: Scope,
  readFunding: ReadRentOccupationFunding<TTransaction>): Promise<RentCashOccupation> {
  const { tenantId, workspaceId, orderId } = scope;
  const funding = await readFunding(tenantId, workspaceId, orderId, tx);
  if (funding.tenantId !== tenantId || funding.workspaceId !== workspaceId || funding.orderId !== orderId) throw pending();
  const { events } = await readOrderCashEvidence(tx, scope, funding);
  const raw = await tx.rentalOrder.findFirst({ where: { id: orderId, tenantId, workspaceId },
    select: { id: true, quoteId: true, currency: true, updatedAt: true, fulfillmentMode: true, rentalAmount: true,
      payableAmount: true, finalPayableAmount: true, chargeLines: true, feeReviews: true, membershipSnapshot: true } });
  if (!raw) throw new NotFoundException("原租金订单不存在或当前不可读");
  const unknown = (basis: unknown): RentCashOccupation => ({ ...scope, currency: funding.currency, assigned: null,
    events, version: hash([scope, funding.currency, funding.sourceOrderUpdatedAt, events, basis]) });
  try {
    const currency = RENTAL_CURRENCY_CODES.find(value => value === raw.currency);
    if (!currency || raw.updatedAt.toISOString() !== funding.sourceOrderUpdatedAt || currency !== funding.currency) throw pending();
    const membership = z.object({ enterpriseContractAndPayer: z.boolean().optional() }).nullable().parse(raw.membershipSnapshot);
    // 财务解释端口不提供企业核销。缺少该原账时，不能以直接收款重建完整企业租金归属。
    if (membership?.enterpriseContractAndPayer && !funding.corporate) return unknown("corporate_cash_unverified");
    const lines = await tx.$queryRaw<{ id: string; cancelledQuantity: number }[]>(sql`SELECT id,"cancelledQuantity"
      FROM rental_order_lines WHERE "orderId"=${orderId} ORDER BY id LIMIT 201`);
    if (lines.length > 200 || !lines.length || Buffer.byteLength(JSON.stringify([raw.chargeLines, raw.feeReviews]), "utf8") > 262144)
      throw pending();
    const order: RentCashOrder = { id: raw.id, quoteId: raw.quoteId, currency,
      updatedAt: raw.updatedAt.toISOString(), fulfillmentMode: raw.fulfillmentMode, lines,
      rentalAmount: cashEvidenceAmount(raw.rentalAmount), payableAmount: cashEvidenceAmount(raw.payableAmount),
      finalPayableAmount: cashEvidenceAmount(raw.finalPayableAmount),
      chargeLines: chargeLines.parse(raw.chargeLines), feeReviews: feeReviews.parse(raw.feeReviews ?? []) };
    const frozen = await readConfirmedRent(tx, tenantId, workspaceId, orderId);
    if (frozen.some(row => row.quoteId !== order.quoteId || row.currency !== order.currency)) throw pending();
    const bases = await readRentCashBases(tx, tenantId, workspaceId, orderId, frozen);
    const entries = await readRentCashEntries(tx, tenantId, workspaceId, orderId);
    const cash = originalRentCashSnapshot(order, funding, frozen, bases, entries);
    return rentCashOccupation(scope, funding.currency, cash, events, [order, frozen, bases, entries, funding.corporate ?? null]);
  } catch (error) {
    if (!(error instanceof ConflictException) && !(error instanceof ServiceUnavailableException)
      && !(error instanceof RentConfirmationSourceInvalid) && !(error instanceof z.ZodError)) throw error;
    return unknown("rent_cash_source_unverified");
  }
}
