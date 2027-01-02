/** 各端只读服务端按受众裁剪的账单快照。每笔原款只出现一次，分配明细既不重记到账也不发起付款。 */
import type { RentalCycleAgreement, RentalCycleCashKind } from "../src/recurring-rental";

export function cycleCashLabel(row: { kind: RentalCycleCashKind; reversedAt?: string }, at: (value: string) => string, en = false) {
  const name = { payment: ["收款", "Payment"], refund: ["退款", "Refund"], corporate_allocation: ["企业核销", "Corporate credit applied"] };
  const label = name[row.kind]?.[en ? 1 : 0] ?? (en ? "Unverified" : "待核实");
  return row.reversedAt ? label + (en ? " · Reversed at " : " · 已冲销于 ") + at(row.reversedAt) : label;
}

const notices = {
  issue: ["待出账", "Ready to bill"], bill_issued: ["账单已生成", "Bill issued"],
  payment_due: ["应付时间", "Payment due"], overdue: ["已逾期，原应付时间", "Overdue since"],
  funding_review: ["请核对原单收退与分配", "Review order payments, refunds and allocations"],
  security_review: ["请核对押金及预授权", "Review the deposit and preauthorization"],
  renewal_review: ["租期将结束，请核对续约", "Review renewal before the rental ends"],
  renewal_pending: ["续约尚未生效，请核对原单收款和保障记录", "Renewal not yet active. Check payments and security on the original order"]
};
const basis = {
  different_balance: ["原订单按整单余额收款，付款前请核对整单金额与到期租金。", "Payment applies to the full order. Compare its balance with rent due before paying."],
  order_balance: ["到期租金与原单未付金额一致，付款请核对原单。", "Rent due matches the unpaid order balance. Review the order before paying."],
  none_due: ["目前没有已到期的未付租金，后续账期和押金请分别核对。", "No unpaid rent is due now. Check upcoming periods and the deposit separately."],
  review: ["到期金额待核，请先核对原单和收退记录。", "Rent due is unverified. Check the original order, payments and refunds."]
};

export function cycleBalance(view: RentalCycleAgreement, money: (amount: number | null) => string,
  at: (time: string) => string, en = false) {
  const i = en ? 1 : 0, missing = en ? "Unverified" : "待核实";
  const { settlement, funding } = view;
  if (!funding) return null;
  const facts: { label: string; value: string }[] = [];
  const add = (cn: string, english: string, amount?: number | null) => facts.push({ label: en ? english : cn,
    value: typeof amount === "number" && Number.isFinite(amount) ? money(amount) : missing });
  add("已出账未付租金", "Unpaid billed rent", settlement?.billedUnpaid);
  if (settlement?.billedExcess !== undefined || view.bills.some(row => row.collection === "excess"))
    add("已出账各期超收合计", "Overpayments across bills", settlement?.billedExcess);
  add("其中已到期", "Due now", settlement?.dueNow);
  add("其中已逾期", "Overdue", settlement?.overdue);
  // 旧版可能在原单取消后仍返回原约定作为待收。只隐藏失效的催收提示，真实收退与解冻沿原账展示。
  const status = view.orderStatus?.toLowerCase();
  const cancelled = view.review === "original_cancelled" || status === "no_show" || status === "cancelled";
  const ended = cancelled || status === "completed";
  const settling = status === "settling";
  const final = settlement?.closeout;
  if (!final && !ended && !settling && (funding.excess !== undefined || settlement?.billedExcess
    || view.reschedules?.length || view.bills.some(row => row.collection === "excess")))
    add("整单超收", "Order overpayment", funding.pending ? null : funding.excess);
  if (final) {
    add("整单核定费用", "Order charges", final.payable);
    if (final.cancellation) {
      add("其中取消费", "Cancellation fee included", final.cancellation.fee);
      add("未履约核减", "Reduction for unfulfilled rental", final.cancellation.unperformedReduction);
    }
    add("整单尚欠", "Order balance due", final.outstanding);
    add("整单超收", "Order overpayment", final.excess);
    facts.push({ label: en ? "Fees pending review" : "待复核费用", value: final.feeReviewPending == null ? missing
      : final.feeReviewPending ? (en ? "Yes" : "有") : (en ? "None" : "无") });
  }
  // 续约增量是申请金额。原资金已到账但尚未核准生效时，整单可收余额可能已为零。
  const awaiting = !ended && !settling && (settlement?.pendingRenewal || view.renewals?.some(row => row.status === "pending_payment"));
  if (awaiting) add("未生效续约的租金及费用增量", "Additional charges for pending renewal", settlement?.pendingRenewal);
  if (funding.corporatePaid != null) add("原单企业净核销", "Net corporate credit applied", funding.corporatePaid);
  if (view.sources && funding.unallocatedCorporate != null) add("待分配企业核销", "Unallocated corporate credit", funding.unallocatedCorporate);
  const security = funding.security;
  if (ended) {
    add("原约定押金", "Original deposit", view.plan.deposit);
    add("原约定预授权", "Original preauthorization", view.plan.preauthorization);
  } else {
    add("应收押金", "Required deposit", security?.depositRequired);
    if (!settling) add("未收押金", "Deposit outstanding", security?.depositDue);
    add("应有预授权", "Required preauthorization", security?.preauthorizationRequired);
    if (!settling && security?.pendingExtensionDeposit) add("其中续约待补押金", "Deposit for pending renewal", security.pendingExtensionDeposit);
    if (!settling && security?.pendingExtensionPreauthorization) add("其中续约待补预授权", "Preauthorization for pending renewal", security.pendingExtensionPreauthorization);
  }
  if (ended || settling || security?.depositRefunded) add("已退押金", "Deposit refunded", security?.depositRefunded);
  if (ended || settling || security?.preauthorizationReleased) add("已释放预授权", "Preauthorization released", security?.preauthorizationReleased);
  if (security?.captured) add("已抵租金的保障款", "Security applied to rent", security.captured);
  const period = (n: number) => en ? "Period " + n : "第 " + n + " 期";
  const reminders = (view.reminders ?? []).filter(({ kind }) => {
    if (!ended && !settling) return true;
    if (kind === "security_review") return settling || final?.checks?.securityPending === null
      || funding.depositHeld !== 0 || funding.preauthorizationHeld !== 0;
    if (kind === "renewal_review" || kind === "renewal_pending") return false;
    return !cancelled || kind === "bill_issued" || kind === "funding_review";
  }).map(row => [row.sequence && period(row.sequence), notices[row.kind]?.[i] ?? missing,
    row.eventAt && at(row.eventAt)].filter(Boolean).join(" · "));
  const transactions = (settlement?.transactions ?? []).map(row => ({
    title: [cycleCashLabel(row, at, en), money(row.amount), at(row.occurredAt)].join(" · "),
    entries: row.applied.map(item => [period(item.sequence), money(item.amount), (en ? "Allocated " : "分配于 ") + at(item.allocatedAt)].join(" · "))
  }));
  const rentNote = settlement && basis[settlement.basis]?.[i] || basis.review[i];
  const note = ended ? (en ? "No additional deposit or preauthorization is due. Check the original order for refunds and releases."
    : "无需再补押金或预授权。核减和超收不代表已经退款，请按原单核对收退与解冻。")
    : settling ? (en ? "Check the deposit and preauthorization history before closing the order. Verify refunds separately."
      : "归还待结，请核对押金和预授权是否曾经足额，退款及解冻另核。") : rentNote;
  const caution = settlement?.billedExcess || view.bills.some(row => row.collection === "excess")
    ? (en ? " A period overpayment does not settle another period. Check the order balance separately."
      : " 各期超收不能自动抵扣其他账期，也不能与整单超收相加。")
    : funding.excess ? (en ? " Check the original payment records for any refund." : " 退款进度请核对原收退记录。") : "";
  const renewal = !awaiting ? "" : !funding.pending && funding.due === 0
    ? (en ? " The order has no unpaid rental charges. Do not pay again. Check the deposit, preauthorization and renewal status separately."
      : " 整单租金及费用已无待收，请勿重复付款。押金、预授权和续约生效结果请分别核对。")
    : (en ? " The order balance already accounts for the renewal request. Check it before making a payment."
      : " 续约增量已计入整单余额，付款前请核对原单未付金额，勿重复相加。");
  return { facts, note: note + caution + renewal, transactions, reminders };
}

export function cycleBalanceText(view: RentalCycleAgreement, money: (amount: number | null) => string, at: (time: string) => string) {
  const data = cycleBalance(view, money, at);
  if (!data) return "";
  return [...data.facts.map(row => row.label + " " + row.value), data.note, ...data.reminders,
    ...data.transactions.map(row => [row.title, ...row.entries].join("\n"))].join("\n");
}
