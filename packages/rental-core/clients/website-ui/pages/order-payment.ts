/** 官网只核原订单的本人资金及续租，不在本地重算租价，也不持久化渠道链接、金额或客户资料。 */
import type { ClientOrderView } from "@rental-os/shared";
import { sessionApi } from "../data/authClient";
import { knownMoney } from "../data/money";
import { websiteStorage } from "../host";
import { validId } from "../waitlist/entry";

export type PaymentMethod = "alipay" | "wechat_pay";
export type PaymentReference = { action: "payment"; key: string; method: PaymentMethod } | { action: "activate"; id: string };
export type PaymentIntent = Awaited<ReturnType<typeof sessionApi.paymentIntentReceipt>>;
export type OrderBalance = Awaited<ReturnType<typeof readOrderBalance>>;
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function paymentReference(key: string): PaymentReference | null {
  const saved = websiteStorage().getItem(key);
  if (saved === null) return null;
  const ref = JSON.parse(saved) as PaymentReference;
  if (ref?.action === "payment" && Object.keys(ref).length === 3 && validId(ref.key)
    && (ref.method === "alipay" || ref.method === "wechat_pay")) return ref;
  if (ref?.action === "activate" && Object.keys(ref).length === 2 && validId(ref.id)) return ref;
  throw new Error("payment_reference");
}

export async function readOrderBalance(order: ClientOrderView) {
  const [funding, extensions] = await Promise.all([sessionApi.orderFunding(order.id), sessionApi.orderExtensions(order.id)]);
  const { rental, deposit, preauthorization } = funding;
  if (funding.orderId !== order.id || !["real", "simulated"].includes(funding.balanceBasis)
    || !amount(rental?.due) || !amount(rental.payable) || rental.payable !== order.finalPayableAmount
    || !amount(rental.pendingExtensionAmount) || !knownMoney(rental.due, order.currency)
    || !Array.isArray(extensions) || extensions.some(row => row?.orderId !== order.id || !validId(row.id))
    || new Set(extensions.map(row => row.id)).size !== extensions.length) throw new Error("payment_basis");
  const pending = extensions.filter(row => row.status === "pending_payment"), extension = pending[0];
  const active = order.status === "renting" || order.status === "ready_for_pickup";
  if (active && (pending.length > 1 || (!extension && rental.pendingExtensionAmount !== 0)
    || extension && (extension.originalEndAt !== (order.effectiveEndAt ?? order.endAt) || extension.currency !== order.currency
      || !amount(extension.payableAmount) || !Number.isFinite(Date.parse(extension.newEndAt))
      || (extension.settlementMode === "monthly" ? 0 : extension.payableAmount) !== rental.pendingExtensionAmount)))
    throw new Error("extension_changed");
  const secured = amount(deposit?.requiredAmount) && amount(deposit.balance) && deposit.balance >= deposit.requiredAmount
    && amount(preauthorization?.requiredAmount) && amount(preauthorization.balance) && preauthorization.balance >= preauthorization.requiredAmount;
  const real = funding.balanceBasis === "real";
  const credit = rental.creditSettlement === true && extension?.settlementMode !== "immediate";
  return { funding, extensions, extension: active ? extension : undefined, secured, credit, real,
    canActivate: real && active && !!extension && secured && rental.due === 0,
    canPay: real && !credit && rental.due > 0 };
}

/** 只有这张支付单的到账原件能证明本次补款，不能拿首期累计实收解锁下一次付款。 */
export function paymentPosted(view: OrderBalance, intent: PaymentIntent) {
  const { funding } = view;
  if (intent.status !== "paid" || !intent.paidAt || !Number.isFinite(Date.parse(intent.paidAt))
    || !view.real || !Array.isArray(funding.events)) return false;
  const matched = funding.events.filter(row => row.idempotencyKey === "payment:" + intent.intentId);
  return matched.length === 1 && matched[0].orderId === funding.orderId && matched[0].instrument === "rental"
    && matched[0].action === "initiate" && matched[0].provider === intent.provider && matched[0].amount === intent.amount
    && funding.rental.collected >= intent.amount;
}

export function checkPaymentIntent(value: PaymentIntent, method: PaymentMethod, order: ClientOrderView, original?: PaymentIntent) {
  if (!validId(value?.intentId) || value.instrument !== "rental" || value.method !== method || value.provider !== method
    || !amount(value.amount) || !value.amount || value.currency !== order.currency
    || !["paid", "pending", "funding_failed", "failed", "closed"].includes(value.status)
    || original && (value.intentId !== original.intentId || value.amount !== original.amount)) throw new Error("payment_changed");
  return value;
}
