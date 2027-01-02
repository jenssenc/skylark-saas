import type { RentalOrder } from "./contracts";
import type { ConfirmedRent } from "./order-rent-confirmation";
import { apportionAssetRent } from "./order-asset-rent";
import { automaticReversalShares } from "./asset-cash-portions";
import { hasOriginalRentalCurrency, sumMoney } from "./money";
import type { RentCashReconciliation } from "./rent-cash-reconciliation";

export const RENT_CASH_FINANCE_READ = ["rental-os:finance:view", "rental-os:finance:reconcile"] as const;
export const RENT_CASH_PENDING = ["cash_unverified", "original_line_unconfirmed", "mixed_or_unlinked",
  "cash_exceeds_original", "cash_allocation_conflict"] as const;
export interface CorporateCashOrigin { kind: "corporate_allocation"; paymentId: string; allocationId: string; paymentAt: string }
export type CorporateRentCash = { customerId: string; events: RentCashEvent[] };
export interface RentCashEvent { id: string; action: "initiate" | "append" | "refund"; amount: number; at: string;
  origin?: CorporateCashOrigin; reversal?: { id: string; at: string } }
export interface RentCashAsset { assetId: string; assetNo: string | null; collected: number; refunded: number; net: number; voided?: number }
type CashTotals = { collected: number; refunded: number; net: number; voided?: number };
type Header = { orderId: string; orderUpdatedAt: string; currency: string; observedAt: string; sources: RentCashEvent[]; reconciliation?: RentCashReconciliation };
/** status 表示原租金能否按单一冻结行自动归属。多行或手工分配改读 reconciliation.allocationStatus。 */
export type ConfirmedRentCash = Header & (
  { status: "pending"; reason: typeof RENT_CASH_PENDING[number]; totals: CashTotals | null }
  | { status: "attributed"; quoteId: string; quoteLine: number; totals: CashTotals; assets: RentCashAsset[] }
);

export interface OrderFundingCashSource {
  tenantId: string; workspaceId: string; orderId: string; currency: string; sourceOrderUpdatedAt: string;
  observedAt: string;
  corporate?: CorporateRentCash;
  rentalCash: { coverage: "unavailable" } | { coverage: "available"; collected: number; refunded: number; netReceived: number };
  events: readonly { id: string; instrument: string; action: string; amount: number; at: string; accounting: string }[];
}
export type RentCashOrder = Pick<RentalOrder, "id" | "quoteId" | "currency" | "updatedAt"
  | "rentalAmount" | "payableAmount" | "finalPayableAmount"> & {
  fulfillmentMode: string;
  lines: readonly { id: string; cancelledQuantity?: number }[];
  chargeLines: readonly { code: string; type: string; amount: number; originalOrderLineId?: string }[];
  feeReviews?: readonly { type: string; status: string; sourceId?: string; decidedAmount?: number }[];
};

/** 原租金与核减沿同一冻结行勾稽。另列的损失费保留在整单应收中，现金归属另核。 */
export function singleRentReductionBasis(order: RentCashOrder, frozen: ConfirmedRent) {
  if (frozen.orderId !== order.id || frozen.quoteId !== order.quoteId || frozen.currency !== order.currency
    || order.lines.length !== 1 || order.lines[0].id !== frozen.orderLineId || (order.lines[0].cancelledQuantity ?? 0) !== 0
    || frozen.quoteLine !== 1 || order.payableAmount !== frozen.amount) return null;
  const originalCharge = order.chargeLines.filter(row => row.type === "rental");
  if (originalCharge.length !== 1 || originalCharge[0].originalOrderLineId !== frozen.orderLineId
    || originalCharge[0].amount !== order.rentalAmount || originalCharge[0].amount < 0) return null;
  const original: number[] = [], reductions: number[] = [], damages: number[] = [];
  const seen = new Set<string>();
  for (const row of order.chargeLines) {
    if (row.type === "deposit" || row.type === "preauthorization") continue;
    if (!Number.isFinite(row.amount) || Math.abs(row.amount) > 9_999_999_999.99
      || Math.round(row.amount * 100) / 100 !== row.amount || seen.has(row.code)) return null;
    seen.add(row.code);
    if (row.type === "rental" || row.type === "discount" || row.type === "coupon") {
      if (row.type !== "rental" && row.amount > 0) return null;
      original.push(row.amount); continue;
    }
    if (row.type === "damage") { damages.push(row.amount); continue; }
    if (row.amount === 0 && (row.type === "service" || row.type === "fulfillment")) continue;
    if (row.type !== "early_return_refund" || row.amount >= 0) return null;
    if (row.code === `early_return_refund:${order.id}`) {
      reductions.push(-row.amount); continue;
    }
    const approved = (order.feeReviews ?? []).filter(review => review.status === "approved"
      && (review.type === "early_return_refund" && !review.sourceId
        || review.type === "carrier_rental_refund" && order.fulfillmentMode === "carrier_shipping" && review.sourceId === "carrier-rental")
      && row.code === `${review.type}:${order.id}:${review.sourceId ?? "order"}` && review.decidedAmount === -row.amount);
    if (approved.length !== 1) return null;
    reductions.push(-row.amount);
  }
  if (reductions.length > 1) return null;
  const reduction = sumMoney(reductions);
  return sumMoney(original) === frozen.amount && reduction <= frozen.amount
    && order.finalPayableAmount === sumMoney([frozen.amount, -reduction, ...damages])
    ? { amount: reduction, exclusive: damages.length === 0 } : null;
}

/** An order-only cash event is attributable without manual evidence only when
 * its entire receivable is independently proven to belong to one frozen fee. */
export function singleRentReduction(order: RentCashOrder, frozen: ConfirmedRent): number | null {
  const basis = singleRentReductionBasis(order, frozen);
  return basis?.exclusive ? basis.amount : null;
}

export function confirmedRentCash(order: RentCashOrder, frozen: readonly ConfirmedRent[], source: OrderFundingCashSource,
  allowAutomaticReversal = false): ConfirmedRentCash {
  const header: Header = { orderId: order.id, orderUpdatedAt: order.updatedAt, currency: source.currency, observedAt: source.observedAt, sources: [] };
  const pending = (reason: typeof RENT_CASH_PENDING[number], totals: CashTotals | null = null): ConfirmedRentCash =>
    ({ ...header, status: "pending", reason, totals });
  if (source.rentalCash.coverage !== "available" || !hasOriginalRentalCurrency(source.currency, order.currency))
    return pending("cash_unverified");
  const original = source.rentalCash;
  const corporate = source.corporate?.events ?? [];
  const voided = sumMoney(corporate.filter(row => row.reversal).map(row => row.amount));
  const collected = sumMoney([original.collected, ...corporate.map(row => row.amount)]), refunded = original.refunded;
  const net = sumMoney([original.netReceived, ...corporate.filter(row => !row.reversal).map(row => row.amount)]);
  const totals = { collected, refunded, net, ...(source.corporate ? { voided } : {}) };
  header.sources = source.events.flatMap(event => event.instrument === "rental" && event.accounting === "original_recorded_funds"
    && (event.action === "initiate" || event.action === "append" || event.action === "refund")
    ? [{ id: event.id, action: event.action, amount: event.amount, at: event.at }] : []);
  header.sources.push(...corporate);
  if (!frozen.length) return pending("original_line_unconfirmed", totals);
  // 人工分配、换续费与范围不完整的原件继续沿调节记录逐笔核销。
  if (frozen.length !== 1 || voided > 0 && !allowAutomaticReversal) return pending("mixed_or_unlinked", totals);
  const record = frozen[0];
  const reduction = singleRentReduction(order, record);
  const directCollected = sumMoney(header.sources.filter(event => event.action !== "refund").map(event => event.amount));
  const directRefunded = sumMoney(header.sources.filter(event => event.action === "refund").map(event => event.amount));
  if (reduction === null || directCollected !== collected || directRefunded !== refunded) return pending("mixed_or_unlinked", totals);
  const effective = sumMoney([collected, -voided]);
  if (effective > record.amount || refunded > reduction || refunded > effective || sumMoney([effective, -refunded]) !== net)
    return pending("cash_exceeds_original", totals);
  const attributed = { ...header, status: "attributed" as const, quoteId: record.quoteId, quoteLine: record.quoteLine, totals };
  if (voided) {
    const assets = automaticReversalShares(record, header.sources, source.observedAt);
    if (!assets || sumMoney(assets.map(row => row.net)) !== net || sumMoney(assets.map(row => row.voided!)) !== voided)
      return pending("cash_allocation_conflict", totals);
    return { ...attributed, assets };
  }
  const receipts = apportionAssetRent(collected, record.assets), refunds = apportionAssetRent(refunded, record.assets);
  if (!receipts || !refunds) return pending("cash_allocation_conflict", totals);
  const assets = record.assets.map(asset => {
    const received = receipts.get(asset.assetId)!.amount, returned = refunds.get(asset.assetId)!.amount;
    return { assetId: asset.assetId, assetNo: asset.assetNo, collected: received, refunded: returned, net: sumMoney([received, -returned]) };
  });
  if (assets.some(asset => asset.net < 0)) return pending("cash_allocation_conflict", totals);
  return { ...attributed, assets };
}
