/** 周期方案和账单的只读展示，不汇总、不补算原金额。 */
import type { RentalCycleAgreement, RentalCyclePeriod, RentalCycleRenewalPreview, RentalCycleReschedulePreview } from "@rental-os/rental-core/clients/miniprogram";
import { cycleBalanceText, cycleCashLabel, cycleFulfillment, cycleQuoteText } from "@rental-os/rental-core/clients/miniprogram";
import { formatMoney } from "../../core/money";
import { formatBusinessDateTime, zoneSupported } from "../../core/time";
export const cycleStatuses = { draft: "协议草稿", active: "协议已生效", withdrawn: "协议已撤回" };
const collections = { unknown: "收款待核", unpaid: "本期未收款", partial: "本期部分收款", settled: "本期已结清", excess: "本期超收待处理" };
const cadences = { fixed_days: "固定日数", calendar_month: "自然月", calendar_quarter: "自然季", monthly_anniversary: "起租日按月周年", yearly_anniversary: "起租日按年周年" };
const reviews = { original_changed: "原订单已变化，请核对原单", original_cancelled: "原单已撤，账期及收退记录继续保留",
  funding_pending: "原资金尚待核对", allocation_pending: "原款存在待分配份额" };
export function cycleMoney(value: unknown, currency: string) {
  return typeof value === "number" && Number.isFinite(value) && currency ? formatMoney(value, currency) + " " + currency : "待核实";
}
const renewalStates = { pending_payment: "资金待核，尚未生效", effective: "续约已生效", cancelled: "续约已取消", expired: "续约已过期" };
export function cycleAt(value: string, zone: string) {
  if (!Number.isFinite(Date.parse(value))) return "待核实";
  return zoneSupported(zone) ? formatBusinessDateTime(value, zone) : value;
}
function periods(rows: RentalCyclePeriod[], currency: string, zone: string) {
  const at = (value: string) => cycleAt(value, zone);
  return rows.map(row => ({ key: String(row.sequence), title: "期次 " + row.sequence + " · " + cycleMoney(row.amount, currency),
    text: ["服务区间 " + at(row.startAt) + " 至 " + at(row.endAt), "原周期区间 " + at(row.periodStartAt) + " 至 " + at(row.periodEndAt),
      "服务天数／原周期天数 " + row.days + " / " + row.periodDays, "出账时点 " + at(row.issueAt), "应付时点 " + at(row.dueAt), "原尾差（分） " + row.roundingCent].join("\n") }));
}
export function presentRenewal(row: RentalCycleRenewalPreview, zone: string) {
  const money = (value: unknown) => cycleMoney(value, row.currency);
  return { facts: ["原到期 " + cycleAt(row.originalEndAt, zone), "申请续至 " + cycleAt(row.newEndAt, zone),
    "续约租金 " + money(row.rentalAmount), "续约申请金额 " + money(row.payableAmount), "增加押金 " + money(row.depositDelta),
    "增加预授权 " + money(row.preAuthDelta)].join("\n"), periods: periods(row.periods, row.currency, zone) };
}
export function presentReschedule(row: RentalCycleReschedulePreview, zone: string, bills: RentalCycleAgreement["bills"]) {
  const money = (value: unknown) => cycleMoney(value, row.currency);
  const period = (label: string, value: RentalCyclePeriod | null) => {
    if (value === null) return label + " 该版未排该期";
    if (!value) return label + " 待核实";
    return [label + " " + cycleAt(value.startAt, zone) + " 至 " + cycleAt(value.endAt, zone),
      "应付时点 " + cycleAt(value.dueAt, zone), "本期金额 " + money(value.amount)].join("\n");
  };
  const issued = row.issuedAdjustments;
  const adjustments = Array.isArray(issued) ? issued.map(item => [
    "已出账期 " + item.sequence + " · 账单编号 " + item.billId + " · 原出账修订 " + item.issuedRevision,
    "原出账金额 " + money(bills.find(bill => bill.billId === item.billId)?.issuedAmount),
    "本期当前金额 " + money(bills.find(bill => bill.billId === item.billId)?.amount),
    period("改期前", item.before), period("改期后", item.after),
    "本次账期差额 " + money(item.differenceAmount),
    ...(item.after === null ? ["本期停开，原账单与收退记录保留。"] : [])
  ].join("\n")) : bills.length ? ["本版未提供已出账期调整依据，请核对原账单。"] : [];
  return { facts: ["原订单 " + row.orderId, "本次报价 " + row.quoteId,
    "原区间 " + cycleAt(row.originalStartAt, zone) + " 至 " + cycleAt(row.originalEndAt, zone),
    "新领取 " + cycleAt(row.startAt, zone), "新归还 " + cycleAt(row.endAt, zone),
    "本次确认截止 " + cycleAt(row.expiresAt, zone), "改期后租金 " + money(row.payableAmount),
    "租金增加 " + money(row.additionalAmount), "租金核减 " + money(row.refundReviewAmount),
    ...adjustments,
    ...(issued?.length ? ["逐期明细用于核对本次整单租金增减，原账单与收退记录保留。"] : []),
    "实际待收、超收和可退金额请沿原订单当前余额核对。确认时仍须复核库存。"].join("\n"), periods: periods(row.periods, row.currency, zone) };
}
export function presentCycle(view: RentalCycleAgreement) {
  const { plan } = view, money = (value: unknown) => cycleMoney(value, view.currency);
  const pricing = cycleQuoteText(plan, money);
  const at = (value: string) => cycleAt(value, plan.timeZone);
  const enterprisePayer = plan.enterprisePayer ? plan.enterprisePayer.name + " · " + plan.enterprisePayer.noticeVersion : "";
  return { title: cycleStatuses[view.status], enterprisePayer, facts: ["协议编号 " + view.agreementId, "原协议修订 " + view.revision,
    ...(enterprisePayer ? ["企业合同及付款主体 " + enterprisePayer] : []),
    ...(view.correction ? ["原变更编号 " + view.correction.changeId + " · 更正于 " + at(view.correction.recordedAt),
      "更正前后租金 " + money(view.correction.originalRent) + " → " + money(view.correction.revisedRent),
      ...view.correction.periods.map(row => "期次 " + row.sequence + " · " + money(row.originalAmount) + " → " + money(row.amount))] : []),
    "核对时点 " + at(view.observedAt), "营业时区 " + plan.timeZone, "原报价 " + plan.quoteNo + " · " + view.quoteId,
    "原报价有效至 " + at(plan.expiresAt), "原协议租期 " + at(plan.startAt) + " 至 " + at(plan.endAt),
    ...(view.confirmedAt ? ["客户确认时间 " + at(view.confirmedAt)] : []), ...(view.orderId ? ["原订单 " + view.orderId] : []),
    "原领取地点编号 " + plan.locationId, plan.terms.pricing === "installments" ? "整段租金分期收款" : "逐周期形成租金",
    cadences[plan.terms.cadence.unit] + (plan.terms.cadence.unit === "fixed_days" ? " · " + plan.terms.cadence.days + " 天" : ""),
    plan.terms.proration === "whole_period" ? "不足整期按整期收费，须明确确认" : "按原周期实际天数折算", "人工确认续约",
    "责任约定 " + plan.terms.liability, "终止约定 " + plan.terms.termination].join("\n"),
    amounts: [{ label: "原租金", value: money(plan.gross) }, { label: "原营销扣减", value: money(plan.marketing) },
      { label: "原优惠券扣减", value: money(plan.coupon) }, { label: "原会员扣减", value: money(plan.membership) },
      { label: "周期计划租金", value: money(plan.rent) }, { label: "原报价应付", value: money(plan.payable) },
      { label: "押金", value: money(plan.deposit) }, { label: "预授权", value: money(plan.preauthorization) }],
    items: pricing.lines, pricing: pricing.summary,
    periods: periods(plan.periods, view.currency, plan.timeZone),
    rescheduleHistoryNote: view.status === "active" && !Array.isArray(view.reschedules) ? "改期历史待核，请查看原订单。" : "",
    reschedules: (view.reschedules ?? []).map(row => ({ ...presentReschedule(row, plan.timeZone, view.bills), id: row.changeId,
      title: "原单已生效改期 · " + at(row.appliedAt),
      evidence: "原变更 " + row.changeId + " · 原提案 " + row.proposalId + " · 生效协议修订 " + row.appliedRevision })),
    renewalNote: view.status !== "active" ? "" : !view.renewals ? "续约记录待核，请核对原订单。" : view.renewals.length ? "" : "截至核对时点暂无续约申请。",
    renewals: (view.renewals ?? []).map(row => ({ ...presentRenewal(row, plan.timeZone), id: row.extensionId,
      title: renewalStates[row.status] ?? "续约状态待核", time: ["申请确认时间 " + at(row.confirmedAt),
        row.status === "effective" && "生效时间 " + (row.effectiveAt ? at(row.effectiveAt) : "待核实")].filter(Boolean).join("\n") })),
    review: view.review ? reviews[view.review] : "",
    balance: cycleBalanceText(view, money, at),
    fulfillment: cycleFulfillment(view, at, false, money),
    funding: view.funding ? ["原单累计实收 " + money(view.funding.collected), "原单累计实退 " + money(view.funding.refunded),
      "原单未付 " + money(view.funding.due), "原单持有押金 " + money(view.funding.depositHeld),
      "原单持有预授权 " + money(view.funding.preauthorizationHeld), view.funding.pending && "原资金尚待核对"].filter(Boolean).join("\n") : "",
    bills: view.bills.map(row => ({ key: row.billId, title: "期次 " + row.sequence + " · " + collections[row.collection] + " · " + money(row.amount),
      text: ["账单编号 " + row.billId, "出账时点 " + at(row.issuedAt), "应付时点 " + at(row.dueAt),
        "本期当前金额 " + money(row.amount), "原出账金额 " + money(row.issuedAmount),
        ...(row.termination ? [row.termination === "stopped" ? "本期停开，原账单与收退记录保留。" : "期内结束，沿原单核费。"] : []),
        ...(row.collection === "excess" ? ["本期超收 " + money(row.excess ?? null)] : []),
        ...(row.corporateApplied == null ? [] : ["本期企业净核销 " + money(row.corporateApplied)]),
        "本期已核收款 " + money(row.collected), "本期已核退款 " + money(row.refunded), "本期未付 " + money(row.unpaid),
        row.overdue == null ? "逾期待核" : row.overdue ? "已逾期" : "截至时点未逾期",
        ...row.allocations.map(item => "原款 " + item.sourceId + " · " + cycleCashLabel(item, at) + " " + money(item.amount)
          + " · 归属编号 " + item.allocationId + " · 登记于 " + at(item.allocatedAt))].join("\n") }))
  };
}
