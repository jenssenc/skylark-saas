/** 只归属已核凭证。部分付款按实际分行，冲回使用同一原款的剩余份额。 */
import { ConflictException } from "@nestjs/common";
import type { PartnerInput, PartnerSettlement } from "./partner-assets";
import { sumMoney } from "./money";

type Paid = PartnerSettlement["payments"][number];
type Allocations = Paid["allocations"];
type Input = PartnerInput<"pay" | "reverse_payment">;

export function paymentState(due: number, paid: number | null): NonNullable<PartnerSettlement["paymentStatus"]> {
  if (due < 0) return "recoverable";
  if (!due) return "not_due";
  if (!paid) return "unpaid";
  if (paid > due) return "overpaid";
  return paid === due ? "paid" : "partial";
}

/** 保留真实超付凭据。某行的多付不抵另一行的欠款，原款冲回后按当前余额解除待核。 */
export function partnerPaymentPosition(bill: PartnerSettlement, cutoff = Infinity) {
  const overpaid = new Map<string, string>();
  let overpaidAt: string | null = null;
  let paid: number | null = null;
  const remaining = new Map<string, number>();
  // 未分到任何凭证的行保持未知。原款全部冲回后仍须保留该行有凭证的零余额。
  const paidByLine = new Map<string, number>();
  for (const line of bill.lines) if (line.confirmed && line.difference !== null && line.difference > 0)
    remaining.set(line.id, line.difference);
  for (const payment of bill.payments) {
    if (Date.parse(payment.recordedAt) > cutoff) continue;
    const sign = payment.action === "pay" ? 1 : -1;
    paid = sumMoney([paid ?? 0, sign * payment.amount]);
    if (bill.difference !== null && paid > bill.difference) overpaidAt ??= payment.recordedAt;
    else overpaidAt = null;
    for (const { lineId, amount } of payment.allocations) {
      const balance = remaining.get(lineId);
      if (balance === undefined) throw new ConflictException("付款分行缺少原确认依据");
      const next = sumMoney([balance, -sign * amount]);
      remaining.set(lineId, next);
      paidByLine.set(lineId, sumMoney([paidByLine.get(lineId) ?? 0, sign * amount]));
      if (next >= 0) overpaid.delete(lineId);
      else if (!overpaid.has(lineId)) overpaid.set(lineId, payment.recordedAt);
    }
  }
  const state = bill.difference === null || !bill.confirmedAt ? null : paymentState(bill.difference, paid);
  return { paid, paidByLine, remaining, overpaid, overpaidAt, paymentStatus: overpaid.size ? "overpaid" as const : state };
}

function balances(bill: PartnerSettlement, input: Input) {
  if (input.action === "pay") {
    const { remaining } = partnerPaymentPosition(bill);
    for (const line of bill.lines) if (line.disputed) remaining.delete(line.id);
    return remaining;
  }
  const original = bill.payments.find(row => row.id === input.paymentId && row.action === "pay");
  if (!original || Date.parse(input.occurredAt) < Date.parse(original.occurredAt))
    throw new ConflictException("冲回须引用本单原付款，发生时间不得早于原款");
  const remaining = new Map(original.allocations.map(row => [row.lineId, row.amount]));
  for (const payment of bill.payments) {
    if (payment.paymentId !== input.paymentId) continue;
    for (const { lineId, amount } of payment.allocations) {
      const prior = remaining.get(lineId);
      if (prior === undefined) throw new ConflictException("冲回行与原付款不一致");
      remaining.set(lineId, sumMoney([prior, -amount]));
    }
  }
  return remaining;
}

export function partnerPaymentAllocations(bill: PartnerSettlement, input: Input): Allocations {
  const remaining = balances(bill, input);
  const positive = [...remaining].filter(([, amount]) => amount > 0);
  // 多行全额结清才可沿各行未付原数自动归属，部分结清不能自创分配比例。
  let allocations = input.allocations;
  if (!allocations) {
    // 确认后才冻结其中一行时，整单付款不能自动变成另一行的超付。确有超付仍可按凭证明确分行。
    const withheld = input.action === "pay" && bill.lines.some(line => line.confirmed && line.disputed && (line.difference ?? 0) > 0);
    if (remaining.size === 1 && !withheld) allocations = [{ lineId: remaining.keys().next().value!, amount: input.amount }];
    else if (positive.length && positive.length <= 1000 && sumMoney(positive.map(([, amount]) => amount)) === input.amount)
      allocations = positive.map(([lineId, amount]) => ({ lineId, amount }));
    else throw new ConflictException("本次凭证涉及多行，请提供原付款或冲回的分行金额");
  }
  if (sumMoney(allocations.map(row => row.amount)) !== input.amount) throw new ConflictException("分行合计须与实际凭证金额相符");
  for (const { lineId, amount } of allocations) {
    const balance = remaining.get(lineId);
    if (balance === undefined) throw new ConflictException("分行须引用本单已确认的可付款行或该笔原款");
    if (input.action === "reverse_payment" && amount > balance) throw new ConflictException("冲回不能超过该行原付款余额");
  }
  return allocations;
}
