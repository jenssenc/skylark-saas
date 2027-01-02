/** 批次只交接原凭证能证明的支出份额。按原操作的子批次顺序复用成本余分，不生成新资金事件。 */
import { ServiceUnavailableException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import { costKey, type Payment } from "./asset-accounting-ledger";
import { splitCostCents, type OperatingLotCostRow } from "./operating-lot-costs";
import type { OperatingLot } from "./operating-lots";
import { sumMoney } from "./money";

export interface LotPaymentShare {
  payment: Payment;
  amount: number;
}

const invalid = () => new ServiceUnavailableException("批次实付交接与原成本份额不一致");

/** 拆后再并时，同一原付款、退款或冲回只恢复为一行，不能超过原凭证。 */
export function combineLotPayments(shares: LotPaymentShare[]) {
  const combined = new Map<string, LotPaymentShare>();
  for (const { payment, amount } of shares) {
    const prior = combined.get(payment.id);
    if (prior && !isDeepStrictEqual(prior.payment, payment)) throw invalid();
    const total = sumMoney([prior?.amount ?? 0, amount]);
    if (amount <= 0 || total > payment.amount) throw invalid();
    combined.set(payment.id, { payment, amount: total });
  }
  return [...combined.values()];
}

/** 已有多笔资金时还要核对原凭证剩余可退额，不能凭分类净额掩盖超额冲回。 */
function validPayments(shares: LotPaymentShare[], total: number) {
  const remaining = new Map<string, { original: Payment; available: number }>();
  const changes = new Map<number, number>();
  let balance = 0;
  for (const { payment, amount } of shares) {
    const at = Date.parse(payment.occurredAt);
    const change = payment.action === "spend" ? amount : -amount;
    if (!Number.isFinite(at)) return false;
    changes.set(at, sumMoney([changes.get(at) ?? 0, change]));
    if (payment.action === "spend") {
      remaining.set(payment.id, { original: payment, available: amount });
    } else {
      const id = payment.originalId;
      const spend = id && remaining.get(id);
      if (!spend || !isDeepStrictEqual(spend.original.source, payment.source)
        || Date.parse(spend.original.occurredAt) > Date.parse(payment.occurredAt)
        || amount > spend.available || payment.action === "reverse" && amount !== spend.available) return false;
      spend.available = sumMoney([spend.available, -amount]);
    }
    balance = sumMoney([balance, change]);
    if (balance < 0 || balance > total) return false;
  }
  // 后补登记可能改变早期余额，不能让后来的退款遮住此前的超付。
  balance = 0;
  for (const [, change] of [...changes].sort(([a], [b]) => a - b)) {
    balance = sumMoney([balance, change]);
    if (balance < 0 || balance > total) return false;
  }
  return true;
}

export function paymentsByCost(shares: LotPaymentShare[]) {
  const result = new Map<string, LotPaymentShare[]>();
  for (const share of shares) {
    const key = costKey(share.payment.source);
    const group = result.get(key) ?? [];
    group.push(share);
    result.set(key, group);
  }
  return result;
}

/** 一次只处理某一父批次、同一接收行及同一分类。多父混合后再切同根时，不能推断哪一笔先流向谁。 */
export function transferLotPaymentGroup(shares: LotPaymentShare[], rows: OperatingLotCostRow[],
  children: OperatingLot[]): Map<string, LotPaymentShare[]> | null {
  const { source } = shares[0].payment;
  const parts = rows.filter(row => row.claimId === source.id);
  const revision = parts[0]?.confirmedCostRevision;
  if (source.kind !== "receipt" || !revision || shares.some(item => item.payment.source.revision > revision)
    || parts.some(row => row.capital === null || row.expense === null || row.confirmedCostRevision !== revision)) return null;
  const total = sumMoney(parts.map(row => row[source.classification]!));
  if (!validPayments(shares, total)) return null;
  const amounts = new Map<string, number>();
  for (const part of parts) {
    const recipients = children.flatMap(child => {
      const portion = child.portions.find(item => item.rootId === part.rootId);
      return portion ? [{ id: child.id, quantity: portion.quantity }] : [];
    });
    const volume = recipients.reduce((sum, row) => sum + row.quantity, 0);
    if (volume < part.quantity) throw invalid();
    const amount = part[source.classification]!;
    if (!amount) continue;
    if (recipients.length === 1) {
      const key = recipients[0].id;
      amounts.set(key, sumMoney([amounts.get(key) ?? 0, amount]));
      continue;
    }
    if (volume !== part.quantity) return null;
    const cents = { capital: Math.round(part.capital! * 100), expense: Math.round(part.expense! * 100) };
    let offset = 0;
    for (const child of recipients) {
      const value = splitCostCents(cents, offset, child.quantity, volume)[source.classification];
      if (value > 0) amounts.set(child.id, sumMoney([amounts.get(child.id) ?? 0, value / 100]));
      offset += child.quantity;
    }
  }
  if (sumMoney(amounts.values()) !== total) throw invalid();
  // 唯一去向保留每笔原金额。跨去向只有整份付清或整份冲回才有逐笔归属依据。
  if (amounts.size > 1 && shares.some(item => item.amount !== total)) return null;
  const result = new Map<string, LotPaymentShare[]>();
  for (const [id, amount] of amounts) {
    result.set(id, amount === total ? shares : shares.map(({ payment }) => ({ payment, amount })));
  }
  return result;
}
