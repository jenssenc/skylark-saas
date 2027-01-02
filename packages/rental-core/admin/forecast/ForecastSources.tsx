/** 同一份原来源的质量和逐笔明细。这里不累计整单金额，也不从缺失推导需求或容量。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts,
  Table, useCompactList } from "@rental-os/platform-admin/ui";
import { assetPeriodTarget, assetProfileId, formatRentalMoney, periodMonth, type ForecastSourceInput } from "@rental-os/rental-core";
import { detailStatusLabels, knownMoney } from "../orders/orderDetailPresentation";
import { reportTaxLabel } from "../catalog/asset-accounting-messages";
import { assetPeriodLocation, RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { RENTAL_ORDER_PAGES } from "../orders/pages";
import { sourceNames, sourceStates, useForecastText } from "./messages";

export function ForecastSources({ input, openOrder, assertCurrent }: {
  input: ForecastSourceInput; openOrder(id: string): void; assertCurrent(): void;
}) {
  const { t, gap } = useForecastText(), { compact, toggle } = useCompactList();
  const host = useCorePageHost();
  const { locale } = useLocale();
  const intentPage = RENTAL_ORDER_PAGES.waitlistDetail, periodPage = RENTAL_CATALOG_PAGES.period;
  const canReadIntent = () => host.pages.has(corePageKey("rental", intentPage.id)) && host.canAccess("rental", intentPage.permissions);
  const canReadPeriod = () => host.pages.has(corePageKey("rental", periodPage.id)) && host.canAccess("rental", periodPage.permissions);
  const intentEntry = (row: ForecastSourceInput["waitlist"][number]) => canReadIntent() ? <Button onClick={() => {
    assertCurrent();
    if (!canReadIntent() || !input.waitlist.includes(row)) return;
    host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: intentPage.id, params: { intentId: row.intentId } }));
  }}>{t("查看当前候补记录")}</Button> : null;
  const periodEntry = (row: ForecastSourceInput["costs"][number]["result"]["assets"][number]) => canReadPeriod()
    && assetPeriodTarget.safeParse(row.target).success && periodMonth.safeParse(row.ledgerMonth).success ? <Button onClick={() => {
      assertCurrent();
      if (!canReadPeriod() || !input.costs.some(cost => cost.result.assets.includes(row))) return;
      const search = new URLSearchParams({ month: row.ledgerMonth });
      host.navigate(resolveCorePageLocation(host.pages, assetPeriodLocation(row.target.kind, row.target.id)) + "?" + search);
    }}>{t("查看当前经营月账")}</Button> : null;
  const at = (value: string | null) => {
    if (!value || !Number.isFinite(Date.parse(value))) return t("待核实");
    return new Intl.DateTimeFormat(locale, { timeZone: input.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset" }).format(new Date(value));
  };
  const interval = (from: string | null, before: string | null) => at(from) + " → " + at(before);
  const issues = (codes: string[]) => codes.length ? codes.map((code, index) => <DataTableText key={JSON.stringify([code, index])}
    primary={gap(code)} secondary={code} />) : "—";
  const money = (value: unknown, currency: string) => knownMoney(value) ? formatRentalMoney(value, currency) : t("待核实");
  const intentFacts = (row: ForecastSourceInput["waitlist"][number]) => {
    const stages: Record<string, string> = { active: "排队中", paused: "已暂停", cancelled: "已取消", expired: "已到期", converted: "已转单" };
    const conversion = row.conversion?.state === "observed" && assetProfileId.safeParse(row.conversion.orderId).success
      && Number.isFinite(Date.parse(row.conversion.createdAt)) ? row.conversion : undefined;
    return <RecordDetailStack><RecordFacts items={[
      { key: "id", label: t("原意向修订"), value: row.intentId + " · " + row.revision, wide: true },
      { key: "status", label: t("截止时点的意向状态"), value: t(Object.prototype.hasOwnProperty.call(stages, row.status) ? stages[row.status] : "待核实") },
      { key: "rental", label: t("原租期"), value: interval(row.startAt, row.endAt), wide: true },
      { key: "observed", label: t("原缺件观察"), value: at(row.observedAt) },
      { key: "identity", label: t("原需求摘要"), value: row.demandIdentity, wide: true },
      { key: "conversion", label: t("截止时点的原单观察"), value: t(conversion ? "已观察到原订单"
        : row.conversion?.state === "not_observed" ? "本次截止未观察到可核原单" : "原单状态待核") },
      ...(conversion ? [
        { key: "order", label: t("原订单"), value: <Button onClick={() => openOrder(conversion.orderId)}>{conversion.orderId}</Button>, wide: true },
        { key: "created", label: t("原单创建时间"), value: at(conversion.createdAt) },
        { key: "linked", label: t("候补关联"), value: t(conversion.associationPending === true ? "原单已成立，候补关联待补齐"
          : conversion.associationPending === false ? "原候补关联已核实" : "待核实") },
        { key: "cancelled", label: t("截至当时已知的撤单时间"), value: typeof conversion.cancelledAt === "string"
          ? at(conversion.cancelledAt) : t(conversion.cancelledAt === null && !row.gaps.includes("later_conversion_state")
            ? "截止时点未记录撤单" : "待核实") }
      ] : []),
      { key: "gaps", label: t("来源缺口"), value: issues(row.gaps), wide: true }
    ]} />{row.originalMissing.map(item => <RecordFacts key={item.itemGroupId} items={[
      { key: "model", label: t("型号"), value: item.itemGroupId },
      { key: "missing", label: t("缺件数量"), value: item.missingQuantity ?? t("待核实") }
    ]} />)}{intentEntry(row)}</RecordDetailStack>;
  };
  const orderFacts = (row: ForecastSourceInput["orders"][number]) => <RecordDetailStack><RecordFacts items={[
    { key: "id", label: t("原订单"), value: row.orderId, wide: true },
    { key: "quote", label: t("原报价"), value: row.quoteId, wide: true },
    { key: "created", label: t("创建时间"), value: at(row.createdAt) },
    { key: "known", label: t("当时可知截止"), value: at(row.knownAt) },
    { key: "rental", label: t("原租期"), value: interval(row.startAt, row.endAt), wide: true },
    { key: "state", label: t("原订单已知状态"), value: row.lifecycle && Object.prototype.hasOwnProperty.call(detailStatusLabels, row.lifecycle.status)
      ? t(detailStatusLabels[row.lifecycle.status as keyof typeof detailStatusLabels]) : t("待核实") },
    ...(row.price ? [
      { key: "payable", label: t("应付金额"), value: money(row.price.payableAmount, row.price.currency) },
      { key: "rentalAmount", label: t("租金"), value: money(row.price.rentalAmount, row.price.currency) },
      { key: "deposit", label: t("押金"), value: money(row.price.depositAmount, row.price.currency) },
      { key: "preauth", label: t("预授权"), value: money(row.price.preAuthAmount, row.price.currency) },
      { key: "tax", label: t("税率"), value: row.price.taxRate ?? t("待核实") },
      { key: "priced", label: t("原报价创建时间"), value: at(row.price.quoteCreatedAt) },
      { key: "base", label: t("原基础价编号与版本"), value: [row.price.priceVersionId ?? t("待核实"),
        row.price.priceVersion ?? t("待核实")].join(" · "), wide: true },
      { key: "plan", label: t("历史计价依据"), value: [row.price.pricingPlanVersion, row.price.ruleVersion,
        row.price.calendarVersion ?? t("待核实")].join(" · "), wide: true }
    ] : [{ key: "price", label: t("原报价金额"), value: t("待核实") }]),
    { key: "gaps", label: t("来源缺口"), value: issues(row.gaps), wide: true }
  ]} />{row.price && <RecordDisclosure title={t("原优惠与附加费用")}>{row.price.adjustments ? <RecordFacts items={[
    { key: "discount", label: t("原折扣金额"), value: money(row.price.adjustments.discountAmount, row.price.currency) },
    { key: "coupon", label: t("原优惠券金额"), value: money(row.price.adjustments.couponAmount, row.price.currency) },
    { key: "service", label: t("原附加服务费"), value: money(row.price.adjustments.serviceAmount, row.price.currency) },
    { key: "fulfillment", label: t("原履约费"), value: money(row.price.adjustments.fulfillmentAmount, row.price.currency) },
    { key: "plans", label: t("原折扣方案编号"), value: Array.isArray(row.price.adjustments.discountPlanIds)
      ? row.price.adjustments.discountPlanIds.join(" · ") || t("原记录未列方案") : t("待核实"), wide: true },
    { key: "couponVersion", label: t("原券模板与版本"), value: row.price.adjustments.couponTemplate
      ? row.price.adjustments.couponTemplate.id + " · " + row.price.adjustments.couponTemplate.version
      : t("原券版本未记录"), wide: true }
  ]} /> : <p>{t("历史优惠与附加费用分项待核，保留原报价金额。")}</p>}</RecordDisclosure>}
  <RecordDisclosure title={t("原商品行")}>{row.lines.map(line => <RecordFacts key={line.quoteLine} items={[
    { key: "line", label: t("原行序号"), value: line.quoteLine },
    { key: "model", label: t("型号"), value: line.itemGroupId ?? t("待核实") },
    { key: "quantity", label: t("数量"), value: line.quantity },
    { key: "unit", label: t("单位"), value: line.unit ?? t("待核实") }
  ]} />)}</RecordDisclosure><Button onClick={() => openOrder(row.orderId)}>{t("查看原订单")}</Button></RecordDetailStack>;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "range", label: t("来源覆盖期间"), value: interval(input.from, input.before), wide: true },
      { key: "known", label: t("当时可知截止"), value: at(input.asOf) },
      { key: "captured", label: t("本次捕获时间"), value: at(input.capturedAt) },
      { key: "zone", label: t("营业时区"), value: input.timeZone },
      { key: "location", label: t("地点"), value: input.locationId },
      { key: "models", label: t("型号"), value: input.itemGroupIds.join(" · "), wide: true },
      { key: "hash", label: t("原输入摘要"), value: input.version + " · " + input.inputSha256, wide: true }
    ]} />
    <Alert type="info" title={t("整单金额只列一次。预约、候补和可用容量分别核对，缺失不记零。")} />
    {(input.waitlist.length > 0 && canReadIntent() || input.costs.length > 0 && canReadPeriod())
      && <Alert type="info" title={t("原件页按当前权限重新读取，历史数值以本页来源快照为准。")} />}
    <ListSection title={t("来源质量")} extra={toggle}><Table rowKey="source" dataSource={input.coverage} pagination={false}
      scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
        { key: "source", label: t("来源"), value: t(sourceNames[row.source]) },
        { key: "state", label: t("状态"), value: t(sourceStates[row.state]) },
        { key: "rows", label: t("原口径行数"), value: row.rows ?? t("待核实") },
        { key: "range", label: t("来源覆盖期间"), value: interval(row.occurredFrom, row.occurredBefore), wide: true },
        { key: "known", label: t("当时可知截止"), value: at(row.knownThrough) },
        { key: "gaps", label: t("来源缺口"), value: issues(row.gaps), wide: true }
      ]} /> : undefined} columns={[
        { title: t("来源"), render: (_, row) => <DataTableText primary={t(sourceNames[row.source])} /> },
        { title: t("状态"), render: (_, row) => <DataTableStatus tone={row.state === "observed" ? "neutral" : "warning"} variant="soft">
          {t(sourceStates[row.state])}</DataTableStatus> },
        { title: t("原口径行数"), render: (_, row) => row.rows ?? t("待核实") },
        { title: t("来源覆盖期间"), render: (_, row) => interval(row.occurredFrom, row.occurredBefore) },
        { title: t("来源缺口"), render: (_, row) => issues(row.gaps) },
        { title: t("详情"), render: (_, row) => <RecordDisclosure title={t("来源去重口径")}>{row.identity}
          <p>{t("当时可知截止") + " · " + at(row.knownThrough)}</p></RecordDisclosure> }
      ]} /></ListSection>
    <ListSection title={t("原订单预约")}><Alert type="info" title={t("来源金额沿原单、币种和税口径，不能作为实收或利润。")} />
      <Table rowKey="orderId" dataSource={input.orders} pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }}
        compactRow={compact ? orderFacts : undefined} columns={[
          { title: t("原订单"), render: (_, row) => <DataTableText primary={row.orderId} secondary={row.quoteId} /> },
          { title: t("创建时间"), render: (_, row) => at(row.createdAt) },
          { title: t("原租期"), render: (_, row) => interval(row.startAt, row.endAt) },
          { title: t("应付金额"), render: (_, row) => row.price ? money(row.price.payableAmount, row.price.currency) : t("待核实") },
          { title: t("详情"), render: (_, row) => <RecordDisclosure title={t("原单明细")}>{orderFacts(row)}</RecordDisclosure> }
        ]} />
    </ListSection>
    <ListSection title={t("独立候补意向")}><Table rowKey={row => row.intentId + ":" + row.revision} dataSource={input.waitlist}
      pagination={{ pageSize: 20 }} scroll={{ x: "max-content" }} compactRow={compact ? intentFacts : undefined} columns={[
        { title: t("原意向修订"), render: (_, row) => <DataTableText primary={row.intentId} secondary={String(row.revision)} /> },
        { title: t("已知修订时间"), render: (_, row) => at(row.revisionAt) },
        { title: t("原租期"), render: (_, row) => interval(row.startAt, row.endAt) },
        { title: t("详情"), render: (_, row) => <RecordDisclosure title={t("原缺件观察")}>{intentFacts(row)}</RecordDisclosure> }
      ]} /></ListSection>
    <ListSection title={t("原库存容量")}><Alert type="info" title={t("容量沿原库存服务已扣减的结果；本次观察不锁货。")} />
      {input.capacity ? <><p>{interval(input.capacity.startAt, input.capacity.endAt) + " · " + at(input.capacity.observedAt)}</p>
        <Table rowKey="itemGroupId" dataSource={input.capacity.lines} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[{ key: "model", label: t("型号"), value: row.itemGroupId },
            { key: "quantity", label: t("可用数量"), value: row.availableQuantity },
            { key: "basis", label: t("原始依据"), value: row.reasons.join(" · ") || "—", wide: true }]} /> : undefined}
          columns={[{ title: t("型号"), dataIndex: "itemGroupId" }, { title: t("可用数量"), dataIndex: "availableQuantity" },
            { title: t("原始依据"), render: (_, row) => row.reasons.join(" · ") || "—" }]} /></> : <p>{t("本次不可核")}</p>}
    </ListSection>
    {!!input.costs.length && <ListSection title={t("原经营归集")}>{input.costs.map(row => <RecordDisclosure key={row.result.itemGroupId}
      title={row.result.itemGroupId}><RecordFacts items={[
        { key: "version", label: t("成本来源版本"), value: row.sourceVersion, wide: true },
        { key: "months", label: t("归集月份范围"), value: [row.result.financeFromMonth ?? t("待核实"), row.result.financeThroughMonth ?? t("待核实")].join(" → ") },
        { key: "gaps", label: t("来源缺口"), value: issues(row.result.gaps), wide: true }
      ]} />{row.result.assets.map(item => <RecordDetailStack key={JSON.stringify(item.target)}><RecordFacts items={[
        { key: "id", label: t("原件"), value: item.label + " · " + item.target.id, wide: true },
        { key: "month", label: t("经营月份"), value: item.ledgerMonth },
        { key: "tax", label: t("税口径"), value: t(reportTaxLabel(item.taxBasis)) },
        { key: "rent", label: t("归属租金"), value: money(item.rent, item.currency) },
        { key: "contribution", label: t("经营贡献"), value: money(item.contribution, item.currency) },
        { key: "cash", label: t("经营净现金贡献"), value: money(item.netCash, item.currency) },
        { key: "gaps", label: t("来源缺口"), value: issues(item.gaps), wide: true }
      ]} />{periodEntry(item)}</RecordDetailStack>)}</RecordDisclosure>)}</ListSection>}
  </RecordDetailStack>;
}
