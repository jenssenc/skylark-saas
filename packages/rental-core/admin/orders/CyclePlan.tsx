/** 只展示原周期试算。区间、账期、优惠和各类金额都由原报价及服务端提供。 */
import { useEffect, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableText, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { RENTAL_PRICING_UNIT_LABELS, type RentalCycleAgreement, type RentalCyclePlan } from "@rental-os/rental-core";
import { cycleQuoteBreakdown } from "@rental-os/rental-core/clients/staff";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "./OrderDetailSummary";
import { cycleCadences, cyclePricing, cycleRenewalStates } from "./cycle-messages";

// 草稿只能在报价和起租两个期限之前办理。保留过时的方案供核对，不再沿它提交。
export function cycleDeadline(plan: Pick<RentalCyclePlan, "expiresAt" | "startAt">) {
  return Math.min(Date.parse(plan.expiresAt), Date.parse(plan.startAt));
}

export function useCycleExpired(plan?: Pick<RentalCyclePlan, "expiresAt" | "startAt">) {
  const deadline = plan && cycleDeadline(plan);
  const [, refresh] = useState(0);
  const expired = deadline !== undefined && !(deadline > Date.now());
  useEffect(() => {
    if (deadline === undefined || expired) return;
    let timer: number;
    const check = () => {
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2147483647));
      else refresh(n => n + 1);
    };
    check();
    return () => window.clearTimeout(timer);
  }, [deadline, expired]);
  return expired;
}

export function cycleTime(value: string, timeZone: string, locale: string) {
  if (!Number.isFinite(Date.parse(value)) || !isValidTimeZone(timeZone)) return;
  return new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

export function CyclePlan({ plan }: { plan: RentalCyclePlan }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const at = (value: string) => cycleTime(value, plan.timeZone, locale) ?? t("待核实");
  const money = (value?: number | null) => value == null || !Number.isFinite(value) ? t("待核实") : <OrderMoney value={value} currency={plan.currency} />;
  const basis = cycleQuoteBreakdown(plan);
  const rateFor = (line: number) => {
    const rate = basis?.byLine.get(line);
    if (!rate) return t("待核实");
    const step = rate.hourGranularityMinutes ? " · " + t("计费步长（分钟）") + " " + rate.hourGranularityMinutes : "";
    return <DataTableText primary={<>{money(rate.baseAmount)} / {t(RENTAL_PRICING_UNIT_LABELS[rate.unit])}</>}
      secondary={t("最低计费单位数") + " " + rate.minimumUnits + step} />;
  };
  return <RecordDetailStack>
    {plan.terms.proration === "whole_period" && <Alert type="warning" title={t("不足整期也按整期收费，须由客户明确确认。")} />}
    <ListSection title={t("原周期方案")}>
      <RecordFacts items={[
        { key: "quote", label: t("原报价"), value: <DataTableText primary={plan.quoteNo} secondary={plan.terms.quoteId} /> },
        ...(plan.enterprisePayer ? [{ key: "payer", label: t("企业合同及付款主体"), value: plan.enterprisePayer.name + " · " + plan.enterprisePayer.noticeVersion, wide: true }] : []),
        { key: "expiry", label: t("原报价有效至"), value: at(plan.expiresAt) },
        { key: "range", label: t("有限承诺租期"), value: at(plan.startAt) + " — " + at(plan.endAt), wide: true },
        { key: "zone", label: t("营业时区"), value: plan.timeZone },
        { key: "location", label: t("原领取地点编号"), value: plan.locationId },
        { key: "pricing", label: t("周期计价"), value: t(cyclePricing[plan.terms.pricing]) },
        { key: "cadence", label: t("周期规则"), value: t(cycleCadences[plan.terms.cadence.unit])
          + (plan.terms.cadence.unit === "fixed_days" ? " · " + plan.terms.cadence.days + " " + t("天") : "") },
        { key: "proration", label: t("首尾不足期"), value: t(plan.terms.proration === "actual_days" ? "按原周期实际天数折算" : "按整期收费") },
        { key: "issue", label: t("提前出账天数"), value: plan.terms.issueLeadDays },
        { key: "due", label: t("提前应付天数"), value: plan.terms.dueLeadDays },
        { key: "renewal", label: t("续约方式"), value: t("人工确认续约") },
        { key: "liability", label: t("责任约定"), value: plan.terms.liability, wide: true },
        { key: "termination", label: t("终止约定"), value: plan.terms.termination, wide: true },
        { key: "gross", label: t("原租金"), value: money(plan.gross) },
        { key: "marketing", label: t("原营销扣减"), value: money(plan.marketing) },
        { key: "coupon", label: t("原优惠券扣减"), value: money(plan.coupon) },
        { key: "membership", label: t("原会员扣减"), value: money(plan.membership) },
        { key: "rent", label: t("周期计划租金"), value: money(plan.rent) },
        { key: "payable", label: t("原报价应付"), value: money(plan.payable) },
        { key: "deposit", label: t("押金"), value: money(plan.deposit) },
        { key: "preauthorization", label: t("预授权"), value: money(plan.preauthorization) },
        { key: "tax", label: t("原报价税率"), value: plan.taxRate }
      ]} />
    </ListSection>
    <ListSection title={t("周期商品")} extra={toggle}>
      <Table rowKey="quoteLine" dataSource={plan.lines} pagination={false} scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
        { key: "index", label: t("原报价行索引"), value: row.quoteLine }, { key: "quantity", label: t("数量"), value: row.quantity },
        { key: "id", label: t("型号编号"), value: row.itemGroupId, wide: true },
        { key: "rate", label: t("原报价费率"), value: rateFor(row.quoteLine) },
        { key: "gross", label: t("原行租金"), value: money(basis?.byLine.get(row.quoteLine)?.gross) }
      ]} /> : undefined} columns={[
        { title: t("原报价行索引"), dataIndex: "quoteLine" },
        { title: t("型号编号"), dataIndex: "itemGroupId" }, { title: t("数量"), dataIndex: "quantity" },
        { title: t("原报价费率"), render: (_, row) => rateFor(row.quoteLine) },
        { title: t("原行租金"), render: (_, row) => money(basis?.byLine.get(row.quoteLine)?.gross) }
      ]} />
    </ListSection>
    <ListSection title={t("计价与优惠依据")}>
      <p>{t(plan.terms.pricing === "installments" ? "各期分配同一笔原净租金，优惠只扣一次。" : "本次只承诺当前报价覆盖的租期，下一期须另核报价。")}</p>
      {!basis ? <Alert type="warning" title={t("原计价明细待核，请查看原报价。")} /> : <>
        <RecordFacts items={[
          { key: "version", label: t("原计价方案版本"), value: basis.pricingPlanVersion, wide: true },
          { key: "service", label: t("服务费"), value: money(basis.service) },
          { key: "fulfillment", label: t("履约费"), value: money(basis.fulfillment) },
          { key: "otherDiscount", label: t("非租金扣减"), value: money(basis.nonRentDiscount) },
          { key: "otherPayable", label: t("非租金应付"), value: money(basis.nonRentPayable) }
        ]} />
        {basis.groups.map(group => <RecordDisclosure key={group.quoteLines[0]} title={t("原报价行索引") + " · " + group.quoteLines.join(", ")}>
          <RecordFacts items={[
            { key: "gross", label: t("原租金"), value: money(group.gross) },
            { key: "marketing", label: t("原营销扣减"), value: money(group.marketing) },
            { key: "membership", label: t("原会员扣减"), value: money(group.membership) },
            { key: "coupon", label: t("原优惠券扣减"), value: money(group.coupon) },
            { key: "net", label: t("组内净租金"), value: money(group.net) }
          ]} />
        </RecordDisclosure>)}
      </>}
    </ListSection>
    <CyclePeriods title={t("原账期计划")} plan={plan} />
  </RecordDetailStack>;
}

export function CyclePeriods({ title, plan }: { title: string; plan: Pick<RentalCyclePlan, "periods" | "timeZone" | "currency"> }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const at = (value: string) => cycleTime(value, plan.timeZone, locale) ?? t("待核实");
  const money = (value: number) => Number.isFinite(value) ? <OrderMoney value={value} currency={plan.currency} /> : t("待核实");
  return <ListSection title={title} extra={toggle}>
      <Table rowKey="sequence" dataSource={plan.periods} pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "sequence", label: t("期次"), value: row.sequence },
          { key: "range", label: t("服务区间"), value: at(row.startAt) + " — " + at(row.endAt), wide: true },
          { key: "basis", label: t("原周期区间"), value: at(row.periodStartAt) + " — " + at(row.periodEndAt), wide: true },
          { key: "days", label: t("服务天数／原周期天数"), value: row.days + " / " + row.periodDays },
          { key: "issue", label: t("出账时点"), value: at(row.issueAt) },
          { key: "due", label: t("应付时点"), value: at(row.dueAt) },
          { key: "amount", label: t("本期租金"), value: money(row.amount) },
          { key: "rounding", label: t("原尾差（分）"), value: row.roundingCent }
        ]} /> : undefined} columns={[
          { title: t("期次"), dataIndex: "sequence" },
          { title: t("服务区间"), render: (_, row) => <DataTableText primary={at(row.startAt)} secondary={at(row.endAt)} /> },
          { title: t("原周期区间"), render: (_, row) => <DataTableText primary={at(row.periodStartAt)} secondary={at(row.periodEndAt)} /> },
          { title: t("服务天数／原周期天数"), render: (_, row) => row.days + " / " + row.periodDays },
          { title: t("出账时点"), render: (_, row) => at(row.issueAt) },
          { title: t("应付时点"), render: (_, row) => at(row.dueAt) },
          { title: t("本期租金"), render: (_, row) => money(row.amount) },
          { title: t("原尾差（分）"), dataIndex: "roundingCent" }
        ]} />
    </ListSection>;
}

export function CycleRenewals({ view }: { view: RentalCycleAgreement }) {
  const { t, locale } = useLocale(), { timeZone } = view.plan;
  const at = (value: string) => cycleTime(value, timeZone, locale) ?? t("待核实");
  if (view.status !== "active") return null;
  return <ListSection title={t("周期续约申请")}>
    {!view.renewals && <Alert type="warning" title={t("续约记录待核，请核对原订单。")} />}
    {view.renewals?.length === 0 && <p>{t("截至核对时点暂无续约申请。")}</p>}
    {view.renewals?.map(item => {
      const money = (amount: number) => Number.isFinite(amount) && item.currency ? <OrderMoney value={amount} currency={item.currency} /> : t("待核实");
      return <RecordDisclosure key={item.extensionId} title={[t(cycleRenewalStates[item.status] ?? "待核实"), at(item.newEndAt), item.extensionId].join(" · ")}>
        <RecordFacts items={[
          { key: "previous", label: t("续约前到期时间"), value: at(item.originalEndAt) },
          { key: "next", label: t("申请续至"), value: at(item.newEndAt) },
          { key: "confirmed", label: t("申请确认时间"), value: at(item.confirmedAt) },
          ...(item.status === "cancelled" && item.supersededAt ? [{ key: "superseded", label: t("原续约申请被替换时间"), value: at(item.supersededAt) }] : []),
          ...(item.status === "effective" ? [{ key: "effective", label: t("续约生效时间"), value: item.effectiveAt ? at(item.effectiveAt) : t("待核实") }] : []),
          { key: "rent", label: t("续约租金"), value: money(item.rentalAmount) },
          { key: "amount", label: t("续约申请金额"), value: money(item.payableAmount) },
          { key: "deposit", label: t("增加押金"), value: money(item.depositDelta) },
          { key: "preauth", label: t("增加预授权"), value: money(item.preAuthDelta) }
        ]} />
        <CyclePeriods title={t(item.status === "effective" ? "已接续账期" : "原申请试算账期")} plan={{ timeZone, currency: item.currency, periods: item.periods }} />
      </RecordDisclosure>;
    })}
  </ListSection>;
}
