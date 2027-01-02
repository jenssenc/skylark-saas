/** 按同一协议内的原接收累计分成。只折叠已经确认的结算行，争议、实付和经营净贡献不进入基数。 */
import { cumulativeCents } from "./acquisition-cost-basis";
import { sumMoney } from "./money";
import { inclusiveTaxAmount } from "./rule-defaults";
import type { PartnerSettlementLine, PartnerTerms } from "./partner-assets";

type Fee = PartnerTerms["fee"];
export type ConfirmedPartnerAmounts = {
  byMonth: Map<string, PartnerSettlementLine & { firstConfirmedRevision: number }>;
  basis: number;
};

function shareAt(basis: number, rateBps: number) {
  const cents = Math.round(Math.abs(basis) * 100);
  return Math.sign(basis) * cumulativeCents(cents, rateBps, 10_000) / 100;
}

/** orderEntries 原键依次为费用行、原资金、分配、冲销。冲销只回到同一笔分配。 */
export function partnerCashReference({ sourceId, key }: { sourceId: string; key: string }) {
  let parts: unknown;
  try {
    parts = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parts) || parts.length !== 4) return null;
  const [target, cashEventId, allocationId, reversalId]: unknown[] = parts;
  if (typeof target !== "string" || !target || typeof cashEventId !== "string" || !cashEventId
    || typeof allocationId !== "string" || !allocationId
    || reversalId !== null && (typeof reversalId !== "string" || !reversalId || reversalId === cashEventId)) return null;
  return { line: JSON.stringify([sourceId, target]), cashEventId, allocationId, reversalId,
    originalKey: JSON.stringify([target, cashEventId, allocationId, null]) };
}

/** 存量确认只放行了零税原件。新确认以冻结的原税额为准，历史回读不套现行税率。 */
function netRent(row: PartnerSettlementLine["sources"][number]) {
  const { rent, amount, kind } = row;
  if (rent?.reversal) {
    const ref = partnerCashReference(row);
    const { id, originalKey, originalOccurredAt, originalRecordedAt } = rent.reversal;
    const registered = Date.parse(rent.withdrawal?.originalRecordedAt ?? row.recordedAt);
    if (kind !== "voided" || !ref?.reversalId || ref.reversalId !== id || ref.originalKey !== originalKey
      || ref.cashEventId !== rent.cashEventId || originalRecordedAt !== row.revision
      || !(Date.parse(originalOccurredAt) <= Date.parse(originalRecordedAt) && Date.parse(originalRecordedAt) <= registered
        && Date.parse(originalOccurredAt) <= Date.parse(row.occurredAt) && Date.parse(row.occurredAt) <= registered)) return null;
  }
  if (rent?.withdrawal) {
    const { id, allocationId, originalAmount, originalRecordedAt } = rent.withdrawal;
    if (!id || !allocationId || partnerCashReference(row)?.allocationId !== allocationId || amount !== 0 || !(originalAmount > 0) || rent.tax
      || !(Date.parse(originalRecordedAt) <= Date.parse(row.recordedAt))) return null;
    return 0;
  }
  if (!rent?.tax) return amount;
  const { basis, rate, includedTax, quoteId } = rent.tax;
  if (!quoteId || !(rate > 0 && rate <= 1) || !(includedTax >= 0 && includedTax <= amount)
    || sumMoney([includedTax]) !== includedTax || rent.attributedAmount !== rent.feeAmount) return null;
  const receipt = kind === "received" || kind === "voided";
  if (basis === "quote") {
    if (!receipt || amount !== rent.feeAmount) return null;
  } else {
    const change = rent.reduction?.amount;
    if (change === undefined || !(change < 0 && -change <= rent.feeAmount)) return null;
    if (basis === "adjusted") {
      if (!receipt || amount !== sumMoney([rent.feeAmount, change])) return null;
    } else if (basis !== "reduction" || kind !== "refunded" || amount !== -change) return null;
  }
  // 全额退回核减的税额是调账前后的差。单独拿退款金额拆税可能产生一分尾差。
  const expected = basis === "reduction" ? sumMoney([inclusiveTaxAmount(rent.feeAmount, rate),
    -inclusiveTaxAmount(sumMoney([rent.feeAmount, -amount]), rate)]) : inclusiveTaxAmount(amount, rate);
  return includedTax === expected ? sumMoney([amount, -includedTax]) : null;
}

/** 预览和已确认原件复核使用同一明细口径。核减是退款的依据，只将实际退款减一次。 */
export function partnerSourceAmounts(fee: Fee, sources: PartnerSettlementLine["sources"]) {
  const seen = new Set<string>();
  const charges: number[] = [], deductions: number[] = [];
  for (const row of sources) {
    const key = JSON.stringify([row.kind, row.sourceId, row.key]);
    if (seen.has(key) || !Number.isFinite(row.amount) || row.amount < 0 || sumMoney([row.amount]) !== row.amount) return null;
    seen.add(key);
    if (row.kind === "work_order") {
      if (fee.deduction === "none") return null;
      const tax = row.workIncludedTax;
      if (tax !== undefined && (!(tax >= 0 && tax <= row.amount) || sumMoney([tax]) !== tax)) return null;
      // 旧确认按原已扣金额复核。只有本次明确拆税且扣基数的原件才与未税租金相减。
      deductions.push(fee.deduction === "basis" && tax !== undefined ? sumMoney([row.amount, -tax]) : row.amount);
    } else if (row.kind === "fixed") {
      if (fee.mode !== "fixed") return null;
      charges.push(row.amount);
    } else {
      if (fee.mode !== "share" || !["received", "refunded", "voided"].includes(row.kind)) return null;
      const net = netRent(row);
      if (net === null) return null;
      charges.push(row.kind === "received" ? net : -net);
    }
  }
  return { base: charges.length ? sumMoney(charges) : null, deductions: fee.deduction === "none" ? null : sumMoney(deductions) };
}

/** 同月追加替换该月的计提基数。对累计值取整再求差，逐次退款和冲销不会反复扣同一分尾差。 */
export function partnerLineAmounts(fee: Fee, history: ConfirmedPartnerAmounts | undefined, month: string,
  base: number | null, deductions: number | null): Pick<PartnerSettlementLine, "previouslyConfirmed" | "payable" | "difference" | "share"> {
  const prior = history?.byMonth.get(month);
  const previouslyConfirmed = prior?.payable ?? 0;
  if (base === null || fee.deduction !== "none" && deductions === null)
    return { previouslyConfirmed, payable: null, difference: null };
  if (fee.mode === "fixed") {
    const payable = sumMoney([base, -(deductions ?? 0)]);
    return { previouslyConfirmed, payable, difference: sumMoney([payable, -previouslyConfirmed]) };
  }
  const changed = sumMoney([deductions ?? 0, -(prior?.deductions ?? 0)]);
  const basisBefore = history?.basis ?? 0;
  const basisAfter = sumMoney([basisBefore, base, -(prior?.base ?? 0), fee.deduction === "basis" ? -changed : 0]);
  const deductionChange = fee.deduction === "payable" ? changed : 0;
  const difference = sumMoney([shareAt(basisAfter, fee.rateBps), -shareAt(basisBefore, fee.rateBps), -deductionChange]);
  return { previouslyConfirmed, difference, payable: sumMoney([previouslyConfirmed, difference]),
    share: { rateBps: fee.rateBps, basisBefore, basisAfter, deductionChange } };
}
