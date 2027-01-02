/** 本人周期方案与账单只展示服务端原值，押金、租金及实收各自列示。 */
import type { RentalCycleAgreement, RentalCyclePeriod, RentalCycleRenewalPreview, RentalCycleReschedulePreview } from "@rental-os/rental-core/clients/website";
import { cycleBalance, cycleCashLabel, cycleFulfillment, cycleQuoteBreakdown } from "@rental-os/rental-core/clients/website";
import { originalBookingUnitLabel } from "../features/ai-native/booking-handoff";
import { useSite } from "../SiteContext";
import { knownMoney } from "../data/money";
import { wallTime } from "../waitlist/DemandEditor";
import { orderStatusLabel } from "../i18n";

const statuses = { draft: ["协议草稿", "Draft agreement"], active: ["协议已生效", "Agreement active"], withdrawn: ["协议已撤回", "Agreement withdrawn"] };
const collections = { unknown: ["收款待核", "Collections unverified"], unpaid: ["本期未收款", "Period unpaid"],
  partial: ["本期部分收款", "Period partially paid"], settled: ["本期已结清", "Period settled"], excess: ["本期超收待处理", "Overpayment needs review"] };
const reviews = { original_changed: ["原订单已变化，请核对原单", "The original order changed. Review the order."],
  original_cancelled: ["原单已撤，账期及收退记录继续保留", "The original order was cancelled. Periods, receipts and refunds are retained."],
  funding_pending: ["原资金尚待核对", "Original funding needs verification"], allocation_pending: ["原款存在待分配份额", "Original funds have unallocated shares"] };
const cadences = { fixed_days: ["固定日数", "Fixed days"], calendar_month: ["自然月", "Calendar month"], calendar_quarter: ["自然季", "Calendar quarter"],
  monthly_anniversary: ["起租日按月周年", "Monthly rental anniversary"], yearly_anniversary: ["起租日按年周年", "Yearly rental anniversary"] };

const renewalStates = {
  pending_payment: ["资金待核，尚未生效", "Awaiting funds verification, not yet effective"], effective: ["续约已生效", "Renewal effective"],
  cancelled: ["续约已取消", "Renewal cancelled"], expired: ["续约已过期", "Renewal expired"]
};
export function cycleDate(value: string, zone: string, en: boolean) {
  try { if (value) return wallTime(value, zone).replace("T", " "); } catch { /* 旧记录缺少营业时区。 */ }
  return en ? "Pending verification" : "待核实";
}
function Periods({ rows, currency, zone }: { rows: RentalCyclePeriod[]; currency: string; zone: string }) {
  const en = useSite().language === "en";
  const at = (value: string) => cycleDate(value, zone, en);
  return <>{rows.map(row => <details key={row.sequence} className="wait-item">
    <summary>{en ? "Period" : "期次"} {row.sequence} · {knownMoney(row.amount, currency) ?? (en ? "Amount unverified" : "金额待核实")} · {at(row.startAt)} — {at(row.endAt)}</summary>
    <p>{en ? "Original cycle interval" : "原周期区间"} · {at(row.periodStartAt)} — {at(row.periodEndAt)}</p>
    <p>{en ? "Service / cycle days" : "服务天数／原周期天数"} · {row.days} / {row.periodDays}</p>
    <p>{en ? "Issue time" : "出账时点"} · {at(row.issueAt)}</p>
    <p>{en ? "Payment due" : "应付时点"} · {at(row.dueAt)}</p>
    <p>{en ? "Rounding adjustment (cents)" : "原尾差（分）"} · {row.roundingCent}</p>
  </details>)}</>;
}
export function RenewalTerms({ offer, zone }: { offer: RentalCycleRenewalPreview; zone: string }) {
  const en = useSite().language === "en";
  const money = (value: unknown) => knownMoney(value, offer.currency) ?? (en ? "Amount unverified" : "金额待核实");
  return <>
    <p>{en ? "Original order" : "原订单"} · {offer.orderId}</p>
    <p>{en ? "Previous end" : "原到期"} · {cycleDate(offer.originalEndAt, zone, en)} · {zone}</p>
    <p>{en ? "Requested end" : "申请续至"} · {cycleDate(offer.newEndAt, zone, en)} · {zone}</p>
    <div className="wait-grid">
      <p>{en ? "Additional rent" : "续约租金"} · {money(offer.rentalAmount)}</p>
      <p>{en ? "Renewal request amount" : "续约申请金额"} · {money(offer.payableAmount)}</p>
      <p>{en ? "Additional deposit" : "增加押金"} · {money(offer.depositDelta)}</p>
      <p>{en ? "Additional preauthorization" : "增加预授权"} · {money(offer.preAuthDelta)}</p>
    </div>
    <Periods rows={offer.periods} currency={offer.currency} zone={zone} />
  </>;
}

export function RescheduleTerms({ offer, zone, bills }: { offer: RentalCycleReschedulePreview; zone: string; bills: RentalCycleAgreement["bills"] }) {
  const en = useSite().language === "en";
  const at = (value: string) => cycleDate(value, zone, en);
  const money = (value: number) => knownMoney(value, offer.currency) ?? (en ? "Amount unverified" : "金额待核实");
  return <>
    <p>{en ? "Original order / new quote" : "原订单／本次原报价"} · {offer.orderId} · {offer.quoteId}</p>
    <p>{en ? "Previous term" : "当前原租期"} · {at(offer.originalStartAt)} — {at(offer.originalEndAt)}</p>
    <p>{en ? "Requested term" : "申请改至"} · {at(offer.startAt)} — {at(offer.endAt)} · {zone}</p>
    <p>{en ? "Confirm before (server deadline)" : "确认截止（服务端）"} · {at(offer.expiresAt)}</p>
    <p>{en ? "Rescheduled rent" : "改期后租金"} · {money(offer.payableAmount)}</p>
    <p>{en ? "Rent increase" : "租金增加"} · {money(offer.additionalAmount)}</p>
    <p>{en ? "Rent reduction" : "租金核减"} · {money(offer.refundReviewAmount)}</p>
    <p role="status">{en ? "Check actual amounts due, overpayments and refundable amounts against the original order's current balance. Availability is checked again on confirmation."
      : "实际待收、超收和可退金额请沿原订单当前余额核对。确认时仍须复核库存。"}</p>
    {!Array.isArray(offer.issuedAdjustments) && !!bills.length && <p role="status">{en
      ? "This version has no adjustment evidence for issued periods. Review the original bills." : "本版未提供已出账期调整依据，请核对原账单。"}</p>}
    {offer.issuedAdjustments?.length ? <section>
      <h4>{en ? "Adjustments to issued periods" : "已出账期逐期调整"}</h4>
      <p>{en ? "Period details explain this reschedule's order-level rent change. Original bills, payments and refunds are retained."
        : "逐期明细用于核对本次整单租金增减，原账单与收退记录保留。"}</p>
      {offer.issuedAdjustments.map(row => <details key={row.billId} className="wait-item">
        <summary>{en ? "Period" : "期次"} {row.sequence} · {en ? "Difference" : "本次账期差额"} · {money(row.differenceAmount)}</summary>
        <p>{en ? "Bill ID / original bill revision" : "账单编号／原出账修订"} · {row.billId} · {row.issuedRevision}</p>
        <p>{en ? "Originally billed" : "原出账金额"} · {knownMoney(bills.find(bill => bill.billId === row.billId)?.issuedAmount, offer.currency) ?? (en ? "Amount unverified" : "金额待核实")}</p>
        <p>{en ? "Current period amount" : "本期当前金额"} · {knownMoney(bills.find(bill => bill.billId === row.billId)?.amount, offer.currency) ?? (en ? "Amount unverified" : "金额待核实")}</p>
        <div className="wait-grid">
          <div><h5>{en ? "Before rescheduling" : "改期前"}</h5>
            {row.before === null ? <p>{en ? "This period is absent from this version's schedule." : "该版未排该期。"}</p> : row.before ? <>
              <p>{at(row.before.startAt)} — {at(row.before.endAt)}</p>
              <p>{en ? "Payment due" : "应付时点"} · {at(row.before.dueAt)}</p>
              <p>{en ? "Period amount" : "本期金额"} · {money(row.before.amount)}</p>
            </> : <p>{en ? "Pending verification" : "待核实"}</p>}
          </div>
          <div><h5>{en ? "After rescheduling" : "改期后"}</h5>
            {row.after === null ? <p>{en ? "This period is absent from this version's schedule. Billing for this period stops and the original bill is retained."
              : "该版未排该期，本期停开，原账单保留。"}</p> : row.after ? <>
              <p>{at(row.after.startAt)} — {at(row.after.endAt)}</p>
              <p>{en ? "Payment due" : "应付时点"} · {at(row.after.dueAt)}</p>
              <p>{en ? "Period amount" : "本期金额"} · {money(row.after.amount)}</p>
            </> : <p>{en ? "Pending verification" : "待核实"}</p>}
          </div>
        </div>
      </details>)}
    </section> : null}
    <Periods rows={offer.periods} currency={offer.currency} zone={zone} />
  </>;
}

export function CycleDetails({ view }: { view: RentalCycleAgreement }) {
  const { language, t } = useSite(), en = language === "en", index = en ? 1 : 0;
  const { plan } = view, missing = en ? "Pending verification" : "待核实";
  const money = (amount: unknown) => knownMoney(amount, view.currency) ?? missing;
  const at = (value: string) => cycleDate(value, plan.timeZone, en);
  const pair = (label: string, value: string | number) => <p>{label} · {value}</p>;
  const basis = cycleQuoteBreakdown(plan);
  const balance = cycleBalance(view, money, at, en);
  return <>
    <section className="wait-item">
      <h3>{statuses[view.status]?.[index] ?? missing} · {view.agreementId}</h3>
      {pair(en ? "Agreement revision" : "原协议修订", view.revision)}
      {pair(en ? "Read as of" : "核对时点", at(view.observedAt))}
      {pair(en ? "Business time zone" : "营业时区", plan.timeZone)}
      {pair(en ? "Original quote" : "原报价", plan.quoteNo + " · " + view.quoteId)}
      {plan.enterprisePayer && pair(en ? "Contracting company and payer" : "企业合同及付款主体", plan.enterprisePayer.name + " · " + plan.enterprisePayer.noticeVersion)}
      {pair(en ? "Original quote expires" : "原报价有效至", at(plan.expiresAt))}
      {pair(en ? "Initial term" : "原协议租期", at(plan.startAt) + " — " + at(plan.endAt))}
      {view.confirmedAt && pair(en ? "Confirmed at" : "客户确认时间", at(view.confirmedAt))}
      {pair(en ? "Pickup location ID" : "原领取地点编号", plan.locationId)}
      {pair(en ? "Pricing" : "周期计价", plan.terms.pricing === "installments" ? (en ? "Fixed-term rent in installments" : "整段租金分期收款") : (en ? "Rent charged per cycle" : "逐周期形成租金"))}
      {pair(en ? "Cycle rule" : "周期规则", (cadences[plan.terms.cadence.unit]?.[index] ?? missing)
        + (plan.terms.cadence.unit === "fixed_days" ? " · " + plan.terms.cadence.days + (en ? " days" : " 天") : ""))}
      {pair(en ? "Partial periods" : "首尾不足期", plan.terms.proration === "whole_period" ? (en ? "Charge the whole period" : "按整期收费") : (en ? "Prorate by actual days in the original period" : "按原周期实际天数折算"))}
      {pair(en ? "Renewal" : "续约方式", en ? "Manually confirmed renewal" : "人工确认续约")}
      {pair(en ? "Liability" : "责任约定", plan.terms.liability)}
      {pair(en ? "Termination" : "终止约定", plan.terms.termination)}
      <div className="wait-grid">
        {pair(en ? "Original rent" : "原租金", money(plan.gross))}
        {pair(en ? "Marketing reduction" : "原营销扣减", money(plan.marketing))}
        {pair(en ? "Coupon reduction" : "原优惠券扣减", money(plan.coupon))}
        {pair(en ? "Membership reduction" : "原会员扣减", money(plan.membership))}
        {pair(en ? "Planned rent" : "周期计划租金", money(plan.rent))}
        {pair(en ? "Quote payable" : "原报价应付", money(plan.payable))}
        {pair(en ? "Deposit" : "押金", money(plan.deposit))}
        {pair(en ? "Preauthorization" : "预授权", money(plan.preauthorization))}
      </div>
      {view.review && <p role="status">{reviews[view.review]?.[index] ?? missing}</p>}
      {view.orderStatus && pair(en ? "Original order status" : "原订单状态", orderStatusLabel(view.orderStatus, t))}
    </section>
    <section className="wait-item"><h3>{en ? "Original items" : "原周期商品"}</h3>
      {plan.lines.map(line => {
        const rate = basis?.byLine.get(line.quoteLine);
        return <div key={line.quoteLine}>
          <p>{en ? "Quote line" : "报价行"} {line.quoteLine} · {line.itemGroupId} · {en ? "Quantity" : "数量"} {line.quantity}</p>
          {rate && <p>{money(rate.baseAmount)} / {originalBookingUnitLabel(rate.unit, en)} · {en ? "Minimum units" : "最低计费单位数"} {rate.minimumUnits}
            {rate.hourGranularityMinutes && <> · {en ? "Billing increment (minutes)" : "计费步长（分钟）"} {rate.hourGranularityMinutes}</>}
            {" · "}{en ? "Line rent before discounts" : "原行租金"} {money(rate.gross)}</p>}
        </div>;
      })}
    </section>
    <section className="wait-item"><h3>{en ? "Pricing and discounts" : "计价与优惠依据"}</h3>
      <p>{plan.terms.pricing === "installments"
        ? (en ? "The periods split the original net rent. Discounts apply once." : "各期分配同一笔原净租金，优惠只扣一次。")
        : (en ? "This quote covers this period only. The next period needs a new quote." : "本次只承诺当前报价覆盖的租期，下一期须另核报价。")}</p>
      {!basis ? <p role="status">{en ? "Pricing details need verification. Review the original quote." : "原计价明细待核，请查看原报价。"}</p> : <>
        {pair(en ? "Quoted pricing plan version" : "原计价方案版本", basis.pricingPlanVersion)}
        {basis.groups.map(group => <details key={group.quoteLines[0]}>
          <summary>{en ? "Quote lines" : "报价行"} {group.quoteLines.join(en ? ", " : "、")} · {en ? "Net rent" : "组内净租金"} {money(group.net)}</summary>
          <div className="wait-grid">
            {pair(en ? "Original rent" : "原租金", money(group.gross))}
            {pair(en ? "Marketing reduction" : "原营销扣减", money(group.marketing))}
            {pair(en ? "Membership reduction" : "原会员扣减", money(group.membership))}
            {pair(en ? "Coupon reduction" : "原优惠券扣减", money(group.coupon))}
          </div>
        </details>)}
        <div className="wait-grid">
          {pair(en ? "Service fees" : "服务费", money(basis.service))}
          {pair(en ? "Fulfillment fees" : "履约费", money(basis.fulfillment))}
          {pair(en ? "Discounts on other charges" : "非租金扣减", money(basis.nonRentDiscount))}
          {pair(en ? "Other charges payable" : "非租金应付", money(basis.nonRentPayable))}
        </div>
      </>}
    </section>
    <section className="wait-item"><h3>{en ? "Original period schedule" : "原账期计划"}</h3>
      <Periods rows={plan.periods} currency={view.currency} zone={plan.timeZone} />
    </section>
    {view.status === "active" && !Array.isArray(view.reschedules) && <p role="status">{en
      ? "Reschedule history needs verification. Review the original order." : "改期历史待核，请查看原订单。"}</p>}
    {view.reschedules?.map(row => <details key={row.changeId} className="wait-item">
      <summary>{en ? "Reschedule applied" : "原单已生效改期"} · {at(row.appliedAt)}</summary>
      <p>{en ? "Change / proposal" : "原变更／原提案"} · {row.changeId} · {row.proposalId}</p>
      <p>{en ? "Applied agreement revision" : "生效协议修订"} · {row.appliedRevision}</p>
      <RescheduleTerms offer={row} zone={plan.timeZone} bills={view.bills} />
    </details>)}
    {view.status === "active" && <section className="wait-item">
      <h3>{en ? "Renewal requests" : "续约申请"}</h3>
      {!view.renewals && <p>{en ? "Renewal history unverified. Check the original order." : "续约记录待核，请核对原订单。"}</p>}
      {view.renewals?.length === 0 && <p>{en ? "No renewal requests as of this reading." : "截至核对时点暂无续约申请。"}</p>}
      {view.renewals?.map(row => <details key={row.extensionId} className="wait-item">
        <summary>{renewalStates[row.status]?.[index] ?? missing} · {at(row.newEndAt)} · {row.extensionId}</summary>
        {pair(en ? "Request confirmed" : "申请确认时间", at(row.confirmedAt))}
        {row.status === "effective" && pair(en ? "Effective from" : "生效时间", row.effectiveAt ? at(row.effectiveAt) : missing)}
        <RenewalTerms offer={row} zone={plan.timeZone} />
      </details>)}
    </section>}
    {cycleFulfillment(view, at, en, money).map(group => <details key={group.title} className="wait-item">
      <summary>{group.title}</summary>
      {group.lines.map((text, i) => <p key={i}>{text}</p>)}
    </details>)}
    {view.funding && <section className="wait-item"><h3>{en ? "Original order funds" : "原单资金"}</h3>
      {pair(en ? "Total collected" : "原单累计实收", money(view.funding.collected))}
      {pair(en ? "Total refunded" : "原单累计实退", money(view.funding.refunded))}
      {pair(en ? "Order amount unpaid" : "原单未付", money(view.funding.due))}
      {pair(en ? "Deposit held" : "原单持有押金", money(view.funding.depositHeld))}
      {pair(en ? "Preauthorization held" : "原单持有预授权", money(view.funding.preauthorizationHeld))}
      {view.funding.pending && <p role="status">{en ? "Original funding needs verification" : "原资金尚待核对"}</p>}
    </section>}
    {view.correction && <section className="wait-item">
      <h3>{en ? "Billing correction" : "账期更正记录"}</h3>
      {pair(en ? "Order change" : "原变更编号", view.correction.changeId)}
      {pair(en ? "Recorded at" : "更正登记时间", at(view.correction.recordedAt))}
      {pair(en ? "Rent before and after" : "更正前后租金", money(view.correction.originalRent) + " → " + money(view.correction.revisedRent))}
      {view.correction.periods.map(row => <p key={row.sequence}>{en ? "Period " : "期次 "}{row.sequence} · {money(row.originalAmount)} → {money(row.amount)}</p>)}
    </section>}
    {balance && <section className="wait-item">
      <h3>{en ? "Rent due, payments and refunds" : "到期租金与收退明细"}</h3>
      <div className="wait-grid">{balance.facts.map(item => <p key={item.label}>{item.label} · {item.value}</p>)}</div>
      <p role="status">{balance.note}</p>
      {balance.reminders.map((label, i) => <p key={i}>{label}</p>)}
      {balance.transactions.map((row, i) => <details className="wait-item" key={i}>
        <summary>{row.title}</summary>
        {row.entries.length ? row.entries.map(entry => <p key={entry}>{entry}</p>)
          : <p>{en ? "No confirmed allocation for this transaction." : "此笔收退尚无已核分配。"}</p>}
      </details>)}
    </section>}
    <section className="wait-item"><h3>{en ? "Original period bills" : "原周期账单"}</h3>
      {!view.bills.length && <p>{en ? "No issued bills were returned." : "本次未返回已出账记录。"}</p>}
      {view.bills.map(row => <details key={row.billId} className="wait-item"><summary>
        {en ? "Period" : "期次"} {row.sequence} · {collections[row.collection]?.[index] ?? missing} · {money(row.amount)}
      </summary>
        {pair(en ? "Bill ID" : "账单编号", row.billId)}
        {pair(en ? "Issued" : "出账时点", at(row.issuedAt))}
        {pair(en ? "Payment due" : "应付时点", at(row.dueAt))}
        {pair(en ? "Current period amount" : "本期当前金额", money(row.amount))}
        {pair(en ? "Originally billed" : "原出账金额", money(row.issuedAmount))}
        {row.termination && pair(en ? "Period fulfillment" : "本期履约", row.termination === "stopped"
          ? (en ? "Period stopped. Original bills, payments and refunds are retained." : "本期停开，原账单与收退记录保留。")
          : (en ? "Ended during this period. Review charges on the original order." : "期内结束，沿原单核费。"))}
        {row.collection === "excess" && pair(en ? "Overpaid this period" : "本期超收", money(row.excess ?? null))}
        {row.corporateApplied != null && pair(en ? "Net corporate credit" : "本期企业净核销", money(row.corporateApplied))}
        {pair(en ? "Verified collections" : "本期已核收款", money(row.collected))}
        {pair(en ? "Verified refunds" : "本期已核退款", money(row.refunded))}
        {pair(en ? "Amount unpaid" : "本期未付", money(row.unpaid))}
        {pair(en ? "Overdue" : "逾期", row.overdue == null ? missing : row.overdue ? (en ? "Overdue" : "已逾期") : (en ? "Not overdue as of this read" : "截至时点未逾期"))}
        {row.allocations.map(item => <p key={item.allocationId}>{en ? "Original funds" : "原款"} {item.sourceId} · {en ? "Allocation" : "归属编号"} {item.allocationId}
          {" · "}{cycleCashLabel(item, at, en)} · {money(item.amount)} · {at(item.allocatedAt)}</p>)}
      </details>)}
    </section>
  </>;
}
