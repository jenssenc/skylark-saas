/** 一行是原取货门店的一个型号。数量、转单、现金和成本都取同一服务端快照，跨缺件不累计整单。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableText, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Table } from "@rental-os/platform-admin/ui";
import type { WaitlistAssetResult, WaitlistInsight, WaitlistModelImpact, WaitlistModelKey, WaitlistOperatingView,
  WaitlistSalePlan } from "@rental-os/rental-core";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { accountingGap, reportTaxLabel } from "../catalog/asset-accounting-messages";
import { utilizationRate, utilizationStates, utilizationIssues, UtilizationTimes, useUtilizationDuration } from "../catalog/UtilizationPanel";
import { OrderMoney } from "./OrderDetailSummary";
import { detailFulfillmentLabels, knownMoney } from "./orderDetailPresentation";

export const modelKey = (key: WaitlistModelKey) => JSON.stringify([key.locationId, key.itemGroupId]);
type Labels = { product(id: string): string; place(id: string): string; at(instant: string): string };
const gapNames: Record<string, string> = {
  location_split: "在册期间跨店，整月金额无法归到本店", time_unverified: "缺少本店在册依据，部分金额待核",
  profile_or_location_missing: "经营档案或门店归属待核", changed_after_cutoff: "截至时点后原件已变化，相关金额待核",
  component_basis_required: "请按实际成员核对组合经营", time_missing: "未找到可核对的在册历史",
  accounting_missing: "区间内无可核对的本店经营账", partial_business_month: "当前区间含非完整营业月，仅列历史时长。可切换到本营业月至今核对贡献。"
};
const paybackNames = { covered: "已回本", uncovered: "尚未回本", uncovered_again: "回本后再次未覆盖",
  not_applicable: "不适用", incomplete: "待核实" };

const changeLabels = { reschedule: "改期", pickup: "更换取货地点", return: "更换归还地点", fulfillment: "更换履约方式", substitute: "替代型号" };
export function SelectedPlanChanges({ plan, fallback }: { plan?: WaitlistSalePlan; fallback: string }) {
  const { t } = useLocale();
  if (!plan?.changes?.length) return <>{t(fallback)}</>;
  return <>{plan.changes.map(change => t(change === "substitute" && plan.splitLineIds?.length
    ? "同一行部分换型" : changeLabels[change])).join(" · ")}</>;
}

export function SelectedWaitlistPlan({ plan, product, place, at, currency }: Labels & { plan: WaitlistSalePlan; currency: string }) {
  const { t } = useLocale();
  const listing = (lines: WaitlistSalePlan["selected"]) => lines.map(row => product(row.itemGroupId) + " × " + row.quantity).join(" · ");
  return <ListSection title={t("原清单与选定方案")}><RecordFacts items={[
    { key: "original", label: t("原清单"), value: plan.requested.map(line => line.lineId + " · " + listing([line])).join(" / "), wide: true },
    { key: "selected", label: t("选定清单"), value: listing(plan.selected), wide: true },
    { key: "location", label: t("原取货门店"), value: place(plan.originalLocationId) },
    { key: "pickup", label: t("选定取货门店"), value: place(plan.locationId) },
    { key: "originalReturn", label: t("原归还地点"), value: plan.originalReturnLocationId ? place(plan.originalReturnLocationId) : t("待核实") },
    { key: "return", label: t("选定归还地点"), value: place(plan.returnLocationId) },
    { key: "originalMode", label: t("原履约方式"), value: t(detailFulfillmentLabels[plan.originalFulfillmentMode] ?? "待核实") },
    { key: "mode", label: t("选定履约方式"), value: t(detailFulfillmentLabels[plan.fulfillmentMode] ?? "待核实") },
    { key: "start", label: t("原候补租期"), value: at(plan.originalStartAt) + " — " + at(plan.originalEndAt), wide: true },
    { key: "chosen", label: t("选定租期"), value: at(plan.startAt) + " — " + at(plan.endAt), wide: true },
    { key: "deposit", label: t("报价押金"), value: <OrderMoney value={plan.deposit} currency={currency} /> },
    { key: "observed", label: t("查货时间"), value: at(plan.observedAt) },
    { key: "allocations", label: t("原行与选定型号"), wide: true, value: plan.allocations
      ? plan.allocations.map(row => row.lineId + " → " + product(row.itemGroupId) + " × " + row.quantity).join(" · ")
      : t("原方案未保存逐行拆配份额") }
  ]} /></ListSection>;
}

type Props = Labels & {
  data: WaitlistInsight; compact: boolean; check(): void; change(key: WaitlistModelKey): void; monthToDate(): void;
  showSubstitution(row: WaitlistInsight["substitutions"][number]): void;
  showQuotes(row: WaitlistModelImpact): void; showIntents(row: WaitlistModelImpact, waitingOnly: boolean): void;
};
export function WaitlistOperatingComparison({ data, product, place, at, compact, check, change, monthToDate, showQuotes, showIntents, showSubstitution }: Props) {
  const { t, locale } = useLocale(), duration = useUtilizationDuration();
  const results = new Map(data.operating.map(row => [modelKey(row), row]));
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const money = (n: number | null, currency: string) => knownMoney(n) ? <OrderMoney value={n} currency={currency} /> : t("待核实");
  const name = (row: WaitlistModelKey) => product(row.itemGroupId) + " · " + place(row.locationId);
  const rate = (row: WaitlistModelImpact) => row.conversionRate === null ? t("不适用") : percent.format(row.conversionRate);
  const visible = (row: WaitlistModelKey) => results.get(modelKey(row));
  const time = (row: WaitlistModelKey) => visible(row)?.time.map(u => utilizationRate(u) ?? t(utilizationStates[u.status])).join(" · ") || "—";
  const contribution = (row: WaitlistModelKey) => visible(row)?.totals.length ? visible(row)!.totals.map(total =>
    <div key={JSON.stringify([total.currency, total.taxBasis])}>{money(total.contribution, total.currency)} · {t(reportTaxLabel(total.taxBasis))}</div>) : "—";
  const compare = (row: WaitlistModelKey) => <Button type="link" onClick={() => change({ itemGroupId: row.itemGroupId, locationId: row.locationId })}>
    {t(visible(row) ? "移出经营对比" : "对比经营")}</Button>;
  const substitutionActions = (row: WaitlistInsight["substitutions"][number]) => <>
    {compare(row.selected)}<Button type="link" onClick={() => showSubstitution(row)}>{t("换型成交订单")}</Button>
  </>;
  const actions = (row: WaitlistModelImpact) => <>
    {compare(row)}
    {!!row.intentIds.length && <Button type="link" onClick={() => showIntents(row, false)}>{t("查看相关需求")}</Button>}
    {!!row.waitingIntentIds.length && <Button type="link" onClick={() => showIntents(row, true)}>{t("只看仍缺件")}</Button>}
    {!!row.affectedQuoteIds.length && <Button type="link" onClick={() => showQuotes(row)}>{t("受影响报价")}</Button>}
  </>;
  const breakdown = (row: WaitlistModelImpact) => <RecordDetailStack><RecordFacts items={[
    { key: "waiting", label: t("等待中"), value: row.active }, { key: "paused", label: t("已暂停"), value: row.paused },
    { key: "expired", label: t("已过期"), value: row.expired }, { key: "cancelled", label: t("已取消"), value: row.cancelled },
    { key: "recovered", label: t("已观察到原样恢复"), value: row.recovered }, { key: "unknown", label: t("最新供给待核"), value: row.inconclusive },
    { key: "instant", label: t("当次找货查询"), value: row.instantSearches }, { key: "queries", label: t("当次查询缺件次数"), value: row.instantShortages },
    { key: "it", label: t("缺件后当次转单"), value: row.instantOrders }, { key: "wt", label: t("缺件后候补转单"), value: row.intentOrders },
    { key: "original", label: t("原清单方案"), value: row.original },
    { key: "undo", label: t("成交后撤单"), value: row.cancelledOrders }, { key: "paid", label: t("已核净现金订单数"), value: row.cashOrders }
  ]} />
    {row.adopted && row.affectedOrders > 0 && <>
      <p>{t("按实际成交方案统计。同一订单可有多种变化，订单总数只计一次，撤单另列。")}</p>
      <RecordFacts items={[
        { key: "date", label: t(changeLabels.reschedule), value: row.adopted.reschedule },
        { key: "pickup", label: t(changeLabels.pickup), value: row.adopted.pickup },
        { key: "return", label: t(changeLabels.return), value: row.adopted.return },
        { key: "mode", label: t(changeLabels.fulfillment), value: row.adopted.fulfillment },
        { key: "alt", label: t(changeLabels.substitute), value: row.adopted.substitute },
        { key: "split", label: t("其中同一行部分换型"), value: row.adopted.split },
        { key: "unknown", label: t("换型份额待核"), value: row.adopted.splitUnknown },
        { key: "combined", label: t("同时采用多种变化"), value: row.adopted.combined }
      ]} />
    </>}
  </RecordDetailStack>;
  const payback = (row: WaitlistAssetResult) => t(row.restructuredAt ? "已拆并，回本见后继批次" : paybackNames[row.payback?.status ?? "incomplete"]);
  const period = (row: WaitlistAssetResult, month: string) => <AssetPeriodLink check={check} basis="current" month={row.ledgerMonth ?? month}
    assetId={row.target.kind === "lot" ? "lot:" + row.target.id : row.target.id} />;
  const details = (row: WaitlistAssetResult, month: string) => <RecordFacts items={[
    { key: "label", label: t("资产或批次"), value: row.label, wide: true },
    { key: "tax", label: t("税口径"), value: row.currency + " · " + t(reportTaxLabel(row.taxBasis)) },
    { key: "rent", label: t("归属租金"), value: money(row.rent, row.currency) },
    { key: "expense", label: t("日常费用"), value: money(row.expense, row.currency) },
    { key: "maintenance", label: t("其中养护费用"), value: money(row.maintenance, row.currency) },
    { key: "contribution", label: t("经营贡献"), value: money(row.contribution, row.currency) },
    { key: "net", label: t("经营净现金贡献"), value: money(row.netCash, row.currency) },
    { key: "after", label: t("折旧后贡献"), value: money(row.afterDepreciation, row.currency) },
    { key: "status", label: t("回本状态"), value: payback(row) },
    ...(row.restructuredAt ? [{ key: "transition", label: t("拆并时间"), value: at(row.restructuredAt) }] : []),
    { key: "first", label: t("首次回本日期"), value: row.payback?.firstCoveredAt ?? "—" },
    { key: "remaining", label: t("回本差额"), value: money(row.payback?.remaining ?? null, row.currency) },
    { key: "gaps", label: t("待核缺口"), value: row.gaps.map(code => t(accountingGap(code))).join(" · ") || "—", wide: true },
    { key: "month", label: t("本期最后入账月份"), value: row.ledgerMonth ?? month },
    { key: "link", label: t("核对期间账"), value: period(row, month) }
  ]} />;
  const business = (row: WaitlistOperatingView) => <ListSection key={modelKey(row)} title={name(row)}>
    <RecordDetailStack>
      <p>{at(row.startAt)} — {at(row.endAt)} · {data.timeZone}</p>
      {row.gaps.length > 0 && <Alert type="warning" title={row.gaps.map(g => t(gapNames[g] ?? g)).join(" · ")} />}
      {row.time.map(item => <RecordDetailStack key={item.unit}>
        <RecordFacts items={[
          { key: "unit", label: t("单位"), value: item.unit },
          { key: "rate", label: t("在册利用率"), value: utilizationRate(item) ?? t(utilizationStates[item.status]) },
          { key: "rented", label: t("实际出租数量时长"), value: duration(item.quantityMillis.rented) },
          { key: "idle", label: t("可证闲置时长"), value: duration(item.quantityMillis.idle) },
          { key: "repair", label: t("养护时长"), value: duration(item.quantityMillis.maintenance) },
          { key: "issues", label: t("待核缺口"), value: item.issues.map(code => t(utilizationIssues[code])).join(" · ") || "—", wide: true }
        ]} />
        <RecordDisclosure title={t("核对数量时长")}><UtilizationTimes data={item} /></RecordDisclosure>
      </RecordDetailStack>)}
      {row.assets.some(asset => asset.restructuredAt) && <p>{t("拆并前后的批次各列原发生额。承接的成本和实付只用于后继批次核对回本。")}</p>}
      {row.totals.map(group => <RecordFacts key={JSON.stringify([group.currency, group.taxBasis])} items={[
        { key: "basis", label: t("经营口径"), value: group.currency + " · " + t(reportTaxLabel(group.taxBasis)) },
        { key: "targets", label: t("经营对象"), value: group.targets }, { key: "missing", label: t("含待核项"), value: group.incomplete },
        { key: "rent", label: t("归属租金"), value: money(group.rent, group.currency) },
        { key: "expense", label: t("日常费用"), value: money(group.expense, group.currency) },
        { key: "maintenance", label: t("其中养护费用"), value: money(group.maintenance, group.currency) },
        { key: "contribution", label: t("已核经营贡献"), value: money(group.contribution, group.currency) },
        { key: "cash", label: t("经营净现金贡献"), value: money(group.netCash, group.currency) },
        { key: "after", label: t("折旧后贡献"), value: money(group.afterDepreciation, group.currency) },
        { key: "covered", label: t("已回本"), value: group.covered }, { key: "outstanding", label: t("尚未回本"), value: group.uncovered },
        { key: "unknown", label: t("回本待核"), value: group.paybackPending },
        ...(group.paybackNotApplicable > 0 ? [{ key: "na", label: t("不适用回本"), value: group.paybackNotApplicable }] : []),
        ...(group.restructured > 0 ? [{ key: "transition", label: t("已拆并原批次"), value: group.restructured }] : [])
      ]} />)}
      {row.financeThroughMonth && !!row.assets.length && <RecordDisclosure title={t("单件与批次经营账")}>
        <Table rowKey={a => a.target.kind + a.target.id} pagination={{ pageSize: 20 }} dataSource={row.assets} scroll={{ x: "max-content" }}
          compactRow={compact ? item => details(item, row.financeThroughMonth!) : undefined}
          expandable={compact ? undefined : { expandedRowRender: a => details(a, row.financeThroughMonth!) }} columns={[
            { title: t("资产或批次"), render: (_, a) => <DataTableText primary={a.label} secondary={a.target.id} /> },
            { title: t("税口径"), render: (_, a) => a.currency + " · " + t(reportTaxLabel(a.taxBasis)) },
            { title: t("已核经营贡献"), render: (_, a) => money(a.contribution, a.currency) },
            { title: t("经营净现金贡献"), render: (_, a) => money(a.netCash, a.currency) },
            { title: t("回本状态"), render: (_, a) => payback(a) },
            { title: t("核对期间账"), render: (_, a) => period(a, row.financeThroughMonth!) }
          ]} />
      </RecordDisclosure>}
    </RecordDetailStack>
  </ListSection>;
  return <ListSection title={t("门店与型号经营对比")} extra={<Button onClick={monthToDate}
    disabled={data.period.from === data.businessMonthStart && data.period.before === data.period.asOf || data.businessMonthStart >= data.period.asOf}>
    {t("本营业月至今")}</Button>}>
    <RecordDetailStack>
      <p>{t("按原取货门店统计。共用同一库存的多行只计一次缺件。转单率按登记意向计算，当次查询单列。")}</p>
      <Table rowKey={modelKey} dataSource={data.models} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordDetailStack><RecordFacts items={[
          { key: "name", label: t("型号与门店"), value: name(row), wide: true },
          { key: "affected", label: t("曾缺件的意向"), value: row.affectedIntentIds.length },
          { key: "still", label: t("仍缺数量"), value: row.waitingMissingQuantity ?? "—" },
          { key: "converted", label: t("候补转单率"), value: rate(row) }, { key: "orders", label: t("缺件后转单"), value: row.affectedOrders },
          { key: "time", label: t("在册利用率"), value: time(row) }, { key: "amount", label: t("已核经营贡献"), value: contribution(row) },
          { key: "actions", label: t("操作"), value: actions(row), wide: true }
        ]} /><RecordDisclosure title={t("核对缺件与成交")}>{breakdown(row)}</RecordDisclosure></RecordDetailStack> : undefined}
        expandable={compact ? undefined : { expandedRowRender: breakdown }} columns={[
          { title: t("型号与门店"), render: (_, row) => <DataTableText primary={product(row.itemGroupId)} secondary={place(row.locationId)} /> },
          { title: t("有效登记"), dataIndex: "registered" }, { title: t("曾缺件的意向"), render: (_, row) => row.affectedIntentIds.length },
          { title: t("仍缺数量"), render: (_, row) => row.waitingMissingQuantity ?? "—" },
          { title: t("候补转单率"), render: (_, row) => rate(row) }, { title: t("缺件后转单"), dataIndex: "affectedOrders" },
          { title: t("在册利用率"), render: (_, row) => time(row) }, { title: t("已核经营贡献"), render: (_, row) => contribution(row) },
          { title: t("操作"), render: (_, row) => actions(row) }
        ]} />
      <p className="muted">{t("同一订单可能涉及多个型号。请按原订单核对成交额，勿跨型号累加。贡献仅含已归属的租金和费用，待核项单列。")}</p>
      {!!data.unmappedSubstitutionOrders && <p>{t("缺少逐行换型依据的订单")} · {data.unmappedSubstitutionOrders}</p>}
      {!!data.substitutions?.length && <ListSection title={t("换型去向")}>
        <p>{t("整单撤销后不再重复扣除部分取消。多种来源合并后无法分清撤销去向时，保留数量待核。经营贡献取选定门店的替代型号期间账。")}</p>
        <Table rowKey={row => JSON.stringify([modelKey(row.original), modelKey(row.selected)])} dataSource={data.substitutions}
          pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
            { key: "from", label: t("原型号与取货门店"), value: name(row.original), wide: true },
            { key: "to", label: t("替代型号与取货门店"), value: name(row.selected), wide: true },
            { key: "orders", label: t("成交订单"), value: row.quoteIds.length },
            { key: "quantity", label: t("成交时换型数量"), value: row.quantity },
            { key: "cancelled", label: t("其中整单撤销数量"), value: row.cancelledQuantity },
            { key: "reduced", label: t("部分取消数量"), value: row.reducedQuantity ?? t("待核实") },
            { key: "retained", label: t("保留换型数量"), value: row.retainedQuantity ?? t("待核实") },
            { key: "rate", label: t("在册利用率"), value: time(row.selected) },
            { key: "amount", label: t("已核经营贡献"), value: contribution(row.selected) },
            { key: "actions", label: t("操作"), value: substitutionActions(row), wide: true }
          ]} /> : undefined} columns={[
            { title: t("原型号与取货门店"), render: (_, row) => name(row.original) },
            { title: t("替代型号与取货门店"), render: (_, row) => name(row.selected) },
            { title: t("成交订单"), render: (_, row) => row.quoteIds.length },
            { title: t("成交时换型数量"), dataIndex: "quantity" }, { title: t("其中整单撤销数量"), dataIndex: "cancelledQuantity" },
            { title: t("部分取消数量"), render: (_, row) => row.reducedQuantity ?? t("待核实") },
            { title: t("保留换型数量"), render: (_, row) => row.retainedQuantity ?? t("待核实") },
            { title: t("在册利用率"), render: (_, row) => time(row.selected) },
            { title: t("已核经营贡献"), render: (_, row) => contribution(row.selected) },
            { title: t("操作"), render: (_, row) => substitutionActions(row) }
          ]} />
      </ListSection>}
      {data.operating.map(business)}
    </RecordDetailStack>
  </ListSection>;
}
