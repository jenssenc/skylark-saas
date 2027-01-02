/** 期间读口已经完成币种、冲销、跨月和缺口核对。各视图独立显示原金额，禁止在客户端互相累加。 */
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, Input, ListFilterBar, ListFilterItem, ListSection, RecordDetailStack,
  RecordDisclosure, RecordFacts, Select, Table, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import type { AssetCostReference, AssetPeriodAction, AssetPeriodAmounts, AssetPeriodEntry, AssetPeriodHandover,
  AssetPeriodSnapshot, AssetPeriodView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { sumMoney } from "@rental-os/rental-core/money";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { DispatchCostLink } from "../dispatch/DispatchCostLink";
import { exitTypes, taxes } from "./AssetExitEditor";
import { canReversePayment, periodActions, type PeriodEdit } from "./AssetPeriodEditor";
import { AssetPeriodGapChanges } from "./AssetPeriodGapChanges";
import { AssetCompensationDetails } from "./AssetCompensationDetails";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, rentalAssetLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { UtilizationPanel } from "./UtilizationPanel";
import { PurchaseReturnLookup } from "./PurchaseReturnLookup";
import { accountingGap, accountingMetrics as metrics, lotHandoverGaps } from "./asset-accounting-messages";
import { itemKey, periodCostOrigins, type periodLedgerSelection, type CostFilter } from "./asset-period-selection";
const coverage = { incomplete: "回本依据不足", not_applicable: "不适用", uncovered: "尚未回本", covered: "已回本", uncovered_again: "回本后再次出现缺口" };
export const periodOrigins: Record<AssetPeriodEntry["source"], string> = {
  ...periodCostOrigins, order: "订单",
  disposal: "实物处置", depreciation: "管理折旧", partner: "合作结算"
};
const costKey = (row: AssetCostReference) => [row.kind, row.id, row.revision, row.classification].join(":");
type Metric = keyof AssetPeriodAmounts;

/** 组合和成员沿原件定位。接收成本区分凭证号和采购号，运输成本保留原引用修订。 */
export function usePeriodSource(context: RentalCatalogPageContext, check: () => void, target?: AssetPeriodView["target"], observedAt?: string) {
  const host = useCorePageHost(), { t } = useLocale();
  const access = (to: CorePageLocation) => {
    const page = host.pages.get(corePageKey(to.coreId, to.pageId));
    return !!page && host.canAccess(to.coreId, page.definition.permissions);
  };
  return (source: AssetPeriodEntry["source"], id: string, entry?: AssetPeriodEntry, cost?: AssetCostReference) => {
    if (source === "transport") return <DispatchCostLink id={id} read={context.api.dispatchCost} check={check}
      revision={entry?.source === source && entry.sourceId === id ? entry.revision
        : cost?.kind === source && cost.id === id ? cost.revision : undefined} />;
    let to: CorePageLocation | undefined;
    if (source === "order") to = rentalOrderLocation(id);
    if (source === "work_order") to = rentalWorkOrderLocation(id);
    if (source === "disposal") to = assetExitLocation(id);
    if (source === "partner") to = { coreId: "rental", pageId: "partner-agreement", params: { agreementId: id } };
    const canReadCost = () => host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitionDetail.permissions)
      && host.canAccess("rental", [{ resource: "asset.cost", action: "view" }]);
    if (source === "receipt" && canReadCost()) {
      return <ActionButton label={id} variant="secondary" onAction={async () => {
        check();
        if (!canReadCost()) throw new Error(t("经营读取受限"));
        const { record } = await context.api.receiptCost(id);
        check();
        if (!record || record.id !== id || record.source.claimId !== id) throw new Error(t("原成本来源待核"));
        const target = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id, params: { acquisitionId: record.source.acquisitionId } };
        if (canReadCost() && access(target)) host.navigate(resolveCorePageLocation(host.pages, target) + "?" + new URLSearchParams({ claimId: id }));
      }} />;
    }
    return to && access(to) ? <Button type="link" onClick={() => {
      check();
      if (!to || !access(to)) return;
      const path = resolveCorePageLocation(host.pages, to);
      if (source === "partner" && entry?.source === source && entry.sourceId === id) {
        // 实付月可能晚于费用月，回到原付款记录，不拿支付月份重算分成。
        const params = new URLSearchParams(entry.metric === "expensePaid" ? { tab: "payments" } : { tab: "bills", month: entry.month });
        return host.navigate(path + "?" + params);
      }
      if (source === "disposal" && entry?.source === source && entry.sourceId === id && entry.metric === "disposal") {
        const query = new URLSearchParams({ cashEntry: entry.key });
        if (target) { query.set("kind", target.kind); query.set("targetId", target.id); }
        // 原关期之后的退款或更正不能混入当时核对的处置单。
        if (observedAt) query.set("asOf", observedAt);
        return host.navigate(path + "?" + query);
      }
      if (source !== "order") return host.navigate(path);
      const params = new URLSearchParams({ tab: "finance" });
      if (target && entry?.source === source && entry.sourceId === id) {
        params.set("fromAsset", target.kind === "lot" ? "lot:" + target.id : target.id);
        params.set("metric", entry.metric);
        params.set("month", entry.month);
        params.set("entry", entry.key);
        params.set("recordedAt", entry.recordedAt);
      }
      host.navigate(path + "?" + params);
    }}>{id}</Button> : id;
  };
}

export function AssetPeriodLedger({ context, view, can, check, open, disabled, selectTab, selection, change }: {
  selectTab(tab: string, month?: string, metric?: Metric): void;
  context: RentalCatalogPageContext; view: AssetPeriodView; can(action: AssetPeriodAction): boolean;
  check(): void; open(edit: PeriodEdit): void; disabled: boolean;
  selection: ReturnType<typeof periodLedgerSelection>; change(patch: Record<string, string | undefined>): void;
}) {
  const { t, locale } = useLocale();
  const host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const { current, closed, adjusted, payback, policy } = view;
  const readDepreciation = host.canAccess("rental", [{ resource: "asset.depreciation", action: "view" }]);
  const depreciation = readDepreciation ? view.depreciation : null;
  const unknownBookValue = depreciation && (depreciation.disposedBookValue === null || depreciation.bookValue === null
    || depreciation.schedule.some(row => row.bookValue === null));
  const valuationIssues = readDepreciation ? current.gaps.filter(code => code === "depreciation_handover_changed"
    || code === "depreciation_cost_changed") : [];
  const { tab, tabKey, metric, filter, focused, focusExit, entryKey, isLot, handoverGaps, unassigned, costFilter,
    focusPayment, byId, carried, shares, costRows, paymentRows, selectEntries, selectedCash } = selection;
  const ended = Date.parse(view.endAt) <= Date.parse(view.observedAt);
  const firstCoverageFallback = payback.status === "uncovered" || payback.status === "not_applicable"
    ? coverage[payback.status] : "待核实";
  const exitFilter = { kind: view.target.kind, targetId: view.target.id };
  const observation = tab === "adjusted" ? adjusted?.observedAt : tab === "closed" ? closed?.observedAt : view.observedAt;
  const link = usePeriodSource(context, check, view.target, observation);
  const handoverFilter = { ...exitFilter, asOf: view.observedAt };
  const setFilter = (value?: string) => { check(); change({ month: view.month, ledgerGap: value }); };
  const selectMetric = (key?: Metric) => {
    check();
    // 含调整版尚无调整时显示原版，但切换核算项仍须保留汇总绑定的口径与版本。
    selectTab(tabKey === "adjusted" && tab === "closed" ? "adjusted" : tab, view.month, key);
  };
  const setCostFilter = (next: CostFilter, patch: Record<string, string | undefined> = {}) => {
    check();
    change({ month: view.month, costKind: next.kind, costClass: next.classification, costPeriod: next.period,
      costStatus: next.status, costKeyword: next.keyword, ...patch });
  };
  const origin = (page: CorePageLocation, label: string, params: Record<string, string>) => {
    const definition = host.pages.get(corePageKey(page.coreId, page.pageId))?.definition;
    if (!definition || !host.canAccess(page.coreId, definition.permissions)) return null;
    return <Button type="link" onClick={() => {
      check();
      if (host.canAccess(page.coreId, definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, page) + "?" + new URLSearchParams(params));
    }}>{t(label)}</Button>;
  };
  const lotLink = (lotId: string, month: string, label: string) => origin({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id,
    params: { lotId } }, label, { month, accountingTab: tab });
  const lineage = (month: string) => lotLink(view.target.id, month, "核对父子批次");
  const reviewGap = (code: string) => {
    if (code === "partial_exit") return origin(assetExitLocation(), "资产退出", exitFilter);
    if (isLot && Object.hasOwn(lotHandoverGaps, code)) return lineage(view.month);
    if (code.startsWith("payment_")) return <Button type="link" onClick={() => {
      check();
      // 截至所选月未付的成本可能已经在后来付清，不能用今天的未付筛选隐藏原件。
      setCostFilter({}, { tab: "payments", metric: undefined, ledgerGap: undefined });
    }}>{t("成本与支出")}</Button>;
    if (code.startsWith("depreciation_")) return openMonth(view.month, "investment", t("折旧与回本"));
    if (code === "work_cost_pending" && view.target.kind === "asset") return origin(rentalWorkOrderLocation(), "养护工单", { assetId: view.target.id });
    if (code.startsWith("acquisition_") || code === "ownership_missing" || code === "activation_missing") {
      return view.target.kind === "asset" ? origin(rentalAssetLocation(view.target.id), "经营档案", { tab: "operating", month: view.month, accountingTab: tab })
        : lineage(view.month);
    }
    return null;
  };
  const time = new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (date: string) => time.format(new Date(date));
  const openMonth = (month: string, next: string, label = month) => <Button type="link" onClick={() => {
    check();
    change({ tab: next, month, metric: undefined, ledgerGap: undefined });
  }}>{label}</Button>;
  const money = (amount: number | null | undefined) => amount == null ? t("待核实") : <OrderMoney currency={view.currency} value={amount} />;
  const quantity = (value?: number) => value == null ? t("待核实") : value.toLocaleString(locale) + " " + view.unit;
  // 旧版政策只允许在首次退出前启用，沿用登记原量。数量日始终取逐月原值。
  const policyQuantity = (value?: number) => value === undefined ? t("登记数量") + " · " + quantity(view.quantity) : quantity(value);
  const unitDays = (value: number) => value == null ? t("待核实") : t("{count} {unit}·日", { count: value.toLocaleString(locale), unit: view.unit });
  // 原付款和退回沿同一个事件编号核对。期间、搜索及状态筛选都不能漏减其他月份的退回。
  const corrections = new Map<string, AssetPeriodView["payments"]>();
  for (const row of byId.values()) {
    if (!row.originalId) continue;
    const group = corrections.get(row.originalId) ?? [];
    group.push(row);
    corrections.set(row.originalId, group);
  }
  const entryOriginal = (row: AssetPeriodEntry) => {
    if (row.source === "depreciation") return openMonth(row.month, "investment", t("管理折旧") + " · " + row.revision);
    if (carried.has(itemKey(row))) return <>{row.key} {lineage(row.month)}</>;
    if (Object.hasOwn(periodCostOrigins, row.source) && (row.metric === "capitalPaid" || row.metric === "expensePaid")) {
      const payment = byId.get(row.key);
      if (!payment || payment.source.kind !== row.source || payment.source.id !== row.sourceId
        || String(payment.source.revision) !== row.revision || (payment.source.classification === "capital") !== (row.metric === "capitalPaid"))
        return <DataTableText primary={row.key} secondary={t("未查到对应支出流水，请核对原凭证")} />;
      return <Button type="link" onClick={() => {
        check();
        change({ tab: "payments", entry: payment.id, metric: undefined, ledgerGap: undefined });
      }}>{payment.reference} · {row.key}</Button>;
    }
    return row.key;
  };
  const entries = (rows: AssetPeriodEntry[]) => <Table rowKey={itemKey} dataSource={rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
    compactRow={compact ? row => <RecordFacts items={[
      { key: "source", label: t("原始来源"), value: <>{t(periodOrigins[row.source])} · {link(row.source, row.sourceId, row)}</>, wide: true },
      { key: "revision", label: t("修订"), value: row.revision }, { key: "metric", label: t("核算项"), value: t(metrics[row.metric]) },
      { key: "amount", label: t("金额"), value: money(row.amount) },
      { key: "serviceMonth", label: t("归属月份"), value: row.month }, { key: "occurred", label: t("发生时间"), value: at(row.occurredAt) },
      { key: "recordedMonth", label: t("登记月份"), value: row.recordedMonth }, { key: "recorded", label: t("登记时间"), value: at(row.recordedAt) },
      { key: "original", label: t("原始记录"), value: entryOriginal(row), wide: true }
    ]} /> : undefined} columns={[
    { title: t("原始来源"), render: (_, row) => <>{t(periodOrigins[row.source])} · {link(row.source, row.sourceId, row)}</> },
    { title: t("修订"), dataIndex: "revision" }, { title: t("核算项"), render: (_, row) => t(metrics[row.metric]) },
    { title: t("金额"), render: (_, row) => money(row.amount) },
    { title: t("归属月份"), render: (_, row) => <DataTableText primary={row.month} secondary={at(row.occurredAt)} /> },
    { title: t("登记月份"), render: (_, row) => <DataTableText primary={row.recordedMonth} secondary={at(row.recordedAt)} /> },
    { title: t("原始记录"), render: (_, row) => entryOriginal(row) }
  ]} />;
  const exitEntries = (matches: AssetPeriodEntry[]) => {
    return <>
      <Alert type={matches.length ? "info" : "warning"} title={t(matches.length ? "已定位原处置款" : "当前无法核对这笔处置款")}
        description={t("汇总涵盖整月，导出仅含当前明细。")} action={<Button onClick={() => selectMetric(metric)}>{t("清除回款定位")}</Button>} />
      {entries(matches)}
    </>;
  };
  const breakdown = (rows: AssetPeriodEntry[]) => {
    const shown = selectEntries(rows);
    return <ListSection title={t("归属明细")} extra={toggle} controls={
      <Select allowClear aria-label={t("核算项")} placeholder={t("全部核算项")} value={metric}
        options={Object.entries(metrics).map(([value, label]) => ({ value, label: t(label) }))} onChange={selectMetric} />}>
      {focused && <Alert type={shown.length ? "info" : "warning"}
        title={t(shown.length ? "已定位原订单分录" : "本月未查到对应分录，请核对原订单和经营月份。")}
        description={t("汇总涵盖整月，导出仅含当前明细。")}
        action={<Button onClick={() => selectMetric(metric)}>{t("清除订单定位")}</Button>} />}
      {focusExit ? exitEntries(shown) : entries(shown)}
    </ListSection>;
  };
  const losses = (rows: AssetPeriodSnapshot["compensations"], gap?: string, observedAt = view.observedAt) => {
    const shown = selection.selectLosses(rows, gap);
    if (!shown?.length && !(rows === undefined && !metric && !focused && !focusExit && !gap)) return null;
    return <RecordDisclosure title={t("损失与分款")}>
      <AssetCompensationDetails rows={shown} timeZone={view.timeZone} periodBasis={tab === "recorded" ? "recorded" : "service"}
        period={{ month: view.month, observedAt }}
        order={id => link("order", id)} agreement={id => link("partner", id)} />
    </RecordDisclosure>;
  };
  const summary = (snapshot: AssetPeriodSnapshot) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "version", label: t("版本"), value: snapshot.version }, { key: "at", label: t("截至时点"), value: at(snapshot.observedAt) },
      { key: "gaps", label: t("待核缺口"), value: snapshot.gaps.length },
      ...(Object.keys(metrics) as Metric[]).map(key => {
        const value = snapshot.amounts[key], label = t(metrics[key]);
        return { key, label, value: value == null ? money(value) : <Button type="link" aria-pressed={key === metric}
          title={label + " · " + t("归属明细")} onClick={() => selectMetric(key === metric ? undefined : key)}>{money(value)}</Button> };
      })
    ]} />
    {snapshot.gaps.length > 0 && <ListSection title={t("待核缺口")} controls={
      <Select allowClear showSearch={{ optionFilterProp: "label" }} aria-label={t("待核原因")} placeholder={t("待核原因")} value={filter && snapshot.gaps.includes(filter) ? filter : undefined}
        options={[...new Set(snapshot.gaps)].map(value => ({ value, label: t(accountingGap(value)) }))} onChange={setFilter} />}>
      <Alert type="warning" title={t("存在待核来源，请按原记录核实")}
        description={(filter && snapshot.gaps.includes(filter) ? [filter] : snapshot.gaps).map(code => <div key={code}>
          {t(accountingGap(code))} {reviewGap(code)}
        </div>)} />
    </ListSection>}
    {losses(snapshot.compensations, filter && snapshot.gaps.includes(filter) ? filter : undefined, snapshot.observedAt)}
    {breakdown(snapshot.entries)}
  </RecordDetailStack>;
  const act = (edit: PeriodEdit) => can(edit.action) && <Button disabled={disabled} onClick={() => open(edit)}>{t(periodActions[edit.action])}</Button>;
  const restructured = handoverGaps.includes("lot_restructured");
  const payments = paymentRows.map(payment => {
    const returns = corrections.get(payment.id) ?? [];
    const balance = payment.action === "spend" && !unassigned && !restructured
      ? sumMoney([payment.amount, ...returns.map(row => -row.amount)]) : null;
    return { ...payment, available: balance != null && balance >= 0 ? balance : null };
  });
  const paymentActions = (row: typeof payments[number]) => {
    if (row.action === "refund" && row.source.kind === "receipt")
      return <PurchaseReturnLookup context={context} source={{ refundId: row.id, claimId: row.source.id }} />;
    if (row.action !== "spend" || !row.available) return null;
    const entry = { view, payment: row, available: row.available, corrections: corrections.get(row.id) ?? [] };
    return <>{act({ ...entry, action: "refund" })}
      {canReversePayment(row) ? act({ ...entry, action: "reverse" }) : can("reverse") && <p>{t("仅完整承接原付款时可冲回登记")}</p>}
    </>;
  };
  const originalPayment = (row: AssetPeriodView["payments"][number]) => {
    const original = row.originalId && byId.get(row.originalId);
    if (!row.originalId) return "—";
    if (!original || original.action !== "spend" || costKey(original.source) !== costKey(row.source))
      return <DataTableText primary={row.originalId} secondary={t("原付款待核")} />;
    return <Button type="link" onClick={() => {
      check();
      change({ entry: original.id, tab: "payments", metric: undefined });
    }}>{original.reference} · {original.id}</Button>;
  };
  const choice = (key: "kind" | "classification" | "status" | "period", label: string, options: Record<string, string>) =>
    <ListFilterItem label={t(label)} active={!!costFilter[key]} width="selectWide">
      <Select allowClear aria-label={t(label)} placeholder={t(label)} value={costFilter[key]}
        options={Object.entries(options).map(([value, name]) => ({ value, label: t(name) }))}
        onChange={value => setCostFilter({ ...costFilter, [key]: value })} />
    </ListFilterItem>;
  const costs = <RecordDetailStack>
    {focusPayment ? <Alert type={payments.length || shares.length ? "info" : "warning"}
      title={t(payments.length || shares.length ? "已定位原支出流水" : "未查到对应支出流水，请核对原凭证")}
      description={entryKey} action={<Button onClick={() => setCostFilter(costFilter, { metric: undefined })}>{t("清除支出定位")}</Button>} /> : <ListFilterBar>
      <ListFilterItem width="search"><Input allowClear aria-label={t("查找来源或资金凭证")} placeholder={t("查找来源或资金凭证")}
        value={costFilter.keyword ?? ""} onChange={event => setCostFilter({ ...costFilter, keyword: event.target.value })} /></ListFilterItem>
      {choice("kind", "成本来源", periodCostOrigins)}
      {choice("classification", "分类", { capital: "资本化成本", expense: "日常费用" })}
      {!unassigned && choice("status", "实付核验状态", { outstanding: "尚待核验", settled: "已核清", unknown: "缺实付记录" })}
      {choice("period", "期间筛选", { service: "本月服务及资金发生", recorded: "本月登记" })}
      <ListFilterItem kind="action"><Button onClick={() => setCostFilter({})}>{t("清除筛选")}</Button></ListFilterItem>
    </ListFilterBar>}
    <p>{t("余额读取时点")} · {at(view.observedAt)} · {view.timeZone}　{t("期间筛选只定位原成本与关联流水。实付状态和余额按当前全期记录核对。")}</p>
    {unassigned && <p>{t("仅列已核实的实付份额。原批次款项尚未全部归属，待核验余额暂无法确认。")}</p>}
    {!unassigned && view.payments.some(row => row.originLotId) && <p>{t("当前已核实付包含已承接的原批次份额。")}</p>}
    {!focusPayment && <ListSection title={t("已确认成本")} extra={toggle}>
      <Table rowKey={costKey} dataSource={costRows} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "source", label: t("成本来源"), value: <>{t(periodOrigins[row.kind])} · {link(row.kind, row.id, undefined, row)}</>, wide: true },
          { key: "revision", label: t("修订"), value: row.revision },
          { key: "classification", label: t("分类"), value: t(row.classification === "capital" ? "资本化成本" : "日常费用") },
          { key: "from", label: t("成本服务期间"), value: <>{at(row.serviceFrom)}<br />{at(row.serviceTo)}</>, wide: true },
          { key: "recorded", label: t("登记时间"), value: at(row.recordedAt) },
          { key: "tax", label: t("含税口径"), value: t(row.taxBasis === "tax_included" ? "含税" : "未指定") },
          { key: "amount", label: t("确认金额"), value: money(row.amount) },
          { key: "paid", label: t("当前已核实付"), value: row.paid == null && !unassigned ? t("缺实付记录") : money(row.paid) },
          { key: "balance", label: t("当前待核验余额"), value: unassigned ? t("待核实") : money(row.outstanding) },
          { key: "actions", label: t("操作"), value: row.outstanding > 0 && act({ action: "spend", view, cost: row }), wide: true }
        ]} /> : undefined} columns={[
        { title: t("成本来源"), render: (_, row) => <>{t(periodOrigins[row.kind])} · {link(row.kind, row.id, undefined, row)}</> },
        { title: t("修订"), dataIndex: "revision" }, { title: t("分类"), render: (_, row) => t(row.classification === "capital" ? "资本化成本" : "日常费用") },
        { title: t("成本服务期间"), render: (_, row) => <>{at(row.serviceFrom)}<br />{at(row.serviceTo)}</> },
        { title: t("登记时间"), render: (_, row) => at(row.recordedAt) },
        { title: t("含税口径"), render: (_, row) => t(row.taxBasis === "tax_included" ? "含税" : "未指定") },
        { title: t("确认金额"), render: (_, row) => money(row.amount) },
        { title: t("当前已核实付"), render: (_, row) => row.paid == null && !unassigned ? t("缺实付记录") : money(row.paid) },
        { title: t("当前待核验余额"), render: (_, row) => unassigned ? t("待核实") : money(row.outstanding) },
        { title: t("操作"), render: (_, row) => row.outstanding > 0 && act({ action: "spend", view, cost: row }) }
      ]} />
    </ListSection>}
    {shares.length > 0 && <ListSection title={t("原批次实付份额")}>
      <p>{t("本月发生或登记的承接份额沿用原付款标识。请回原批次核对收据。")}</p>
      {entries(shares)}
    </ListSection>}
    <ListSection title={t(isLot ? "本批次支出核验履历" : "支出核验履历")} extra={focusPayment ? toggle : undefined}>
      <Table<typeof payments[number]> rowKey="id" dataSource={payments} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
        compactRow={compact ? row => <RecordDetailStack>
          <RecordFacts items={[
            { key: "reference", label: t("资金凭证编号"), value: <DataTableText primary={row.reference} secondary={row.id} />, wide: true },
            { key: "action", label: t("动作"), value: t(periodActions[row.action]) },
            ...(isLot ? [{ key: "lot", label: t("登记批次"), value: row.originLotId
              ? lotLink(row.originLotId, view.month, row.originLotId) ?? row.originLotId : t("本批次"), wide: true }] : []),
            { key: "amount", label: t(isLot ? "本批次金额" : "金额"), value: money(row.amount) },
            ...(row.originLotId ? [{ key: "originalAmount", label: t("原行全额"), value: money(row.originAmount) }] : []),
            { key: "available", label: t("可退余额"), value: row.action === "spend" && !restructured ? money(row.available) : "—" },
            { key: "actions", label: t("操作"), value: paymentActions(row), wide: true },
            { key: "original", label: t("原付款"), value: originalPayment(row), wide: true },
            { key: "source", label: t("成本来源"), value: <>{link(row.source.kind, row.source.id, undefined, row.source)} · {row.source.revision} · {t(row.source.classification === "capital" ? "资本化成本" : "日常费用")}</>, wide: true },
            { key: "occurred", label: t("资金发生月"), value: <>{openMonth(businessDateKey(row.occurredAt, view.timeZone).slice(0, 7), "investment")}<br />{at(row.occurredAt)}</> },
            { key: "recorded", label: t("登记月份"), value: <>{openMonth(businessDateKey(row.recordedAt, view.timeZone).slice(0, 7), "recorded")}<br />{at(row.recordedAt)}</> }
          ]} />
          <RecordDisclosure title={t("核对依据")}>{row.evidence}</RecordDisclosure>
        </RecordDetailStack> : undefined} columns={[
        { title: t("资金凭证编号"), render: (_, row) => <DataTableText primary={row.reference} secondary={row.id} /> },
        { title: t("动作"), render: (_, row) => t(periodActions[row.action]) },
        ...(isLot ? [{ title: t("登记批次"), render: (_: unknown, row: typeof payments[number]) => row.originLotId
          ? lotLink(row.originLotId, view.month, row.originLotId) ?? row.originLotId : t("本批次") }] : []),
        { title: t(isLot ? "本批次金额" : "金额"), render: (_, row) => row.originLotId
          ? <DataTableText primary={money(row.amount)} secondary={<>{t("原行全额")} · {money(row.originAmount ?? null)}</>} /> : money(row.amount) },
        { title: t("可退余额"), render: (_, row) => row.action === "spend" && !restructured ? money(row.available) : "—" },
        { title: t("操作"), render: (_, row) => paymentActions(row) },
        { title: t("原付款"), render: (_, row) => originalPayment(row) },
        { title: t("成本来源"), render: (_, row) => <>{link(row.source.kind, row.source.id, undefined, row.source)} · {row.source.revision} · {t(row.source.classification === "capital" ? "资本化成本" : "日常费用")}</> },
        { title: t("资金发生月"), render: (_, row) => <>{openMonth(businessDateKey(row.occurredAt, view.timeZone).slice(0, 7), "investment")}<br />{at(row.occurredAt)}</> },
        { title: t("登记月份"), render: (_, row) => <>{openMonth(businessDateKey(row.recordedAt, view.timeZone).slice(0, 7), "recorded")}<br />{at(row.recordedAt)}</> }
      ]} expandable={compact ? undefined : { expandedRowRender: row => <p>{t("核对依据")} · {row.evidence}</p> }} />
    </ListSection>
  </RecordDetailStack>;
  const investment = <RecordDetailStack>
    <ListSection title={t("现金回本")} extra={toggle}><RecordFacts items={[
      { key: "cutoff", label: t(ended ? "回本截止（不含）" : "回本截至"), value: at(ended ? view.endAt : view.observedAt) + " · " + view.timeZone },
      { key: "state", label: t("状态"), value: t(coverage[payback.status]) },
      { key: "investment", label: t("实付投入"), value: money(payback.investment) },
      { key: "returned", label: t("净回款"), value: money(payback.netReturned) },
      { key: "remaining", label: t("投入减净回款"), value: payback.status === "not_applicable" && payback.remaining === null
        ? t("不适用") : money(payback.remaining) },
      // 原值是营业日，不能作为 UTC 零点再转换时区。
      { key: "first", label: t("首次覆盖"), value: payback.firstCoveredAt
        ? openMonth(payback.firstCoveredAt.slice(0, 7), "investment", payback.firstCoveredAt) : t(firstCoverageFallback) }
    ]} /></ListSection>
    <ListSection title={t("本月回本相关流水")}>{focusExit ? exitEntries(selectedCash) : entries(selectedCash)}</ListSection>
    <ListSection title={t("实际交接与处置回款")} extra={origin(assetExitLocation(), "资产退出", exitFilter)}>
      {current.gaps.includes("partial_exit") && <Alert type="warning" title={t(accountingGap("partial_exit"))} />}
      {!Array.isArray(view.handovers) ? <p>{t("本次核对未提供交接明细")}</p> : <>
        {view.handovers.some(row => row.type === "sell") && <p className="muted">
          {t("原价差额按出售原价与处置净值比较，未调税。处置净实收只计截至时点已核实的收款、撤回和退款。")}
        </p>}
        <Table<AssetPeriodHandover> rowKey="exitId" dataSource={view.handovers} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          locale={{ emptyText: t("截至该时点暂无实际交接") }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "exit", label: t("退出单号"), value: <>{row.exitId} {origin(assetExitLocation(row.exitId), "查看原件", handoverFilter)}</>, wide: true },
            { key: "type", label: t("退出方式"), value: t(exitTypes[row.type]) },
            { key: "revision", label: t("原交接修订"), value: row.revision },
            { key: "at", label: t("实际交接时间"), value: at(row.handedOverAt), wide: true },
            { key: "recorded", label: t("登记时间"), value: at(row.recordedAt), wide: true },
            { key: "quantity", label: t("实际交接数量"), value: quantity(row.quantity) },
            { key: "remaining", label: t("本次交接后剩余"), value: quantity(row.remainingQuantity) },
            ...(readDepreciation ? [
              { key: "book", label: t("处置净值"), value: money(row.bookValue) },
              { key: "residual", label: t("处置份额残值"), value: money(row.residual) }
            ] : []),
            ...(row.type === "sell" ? [
              { key: "price", label: t("出售原价"), value: money(row.saleAmount) },
              { key: "tax", label: t("税口径"), value: row.saleTaxBasis ? t(taxes[row.saleTaxBasis]) : t("待核实") },
              ...(readDepreciation ? [{ key: "difference", label: t("原价差额（未调税）"), value: money(row.saleDifference), wide: true }] : []),
              { key: "net", label: t("处置净实收"), value: money(row.netReceived) },
              { key: "due", label: t("待收金额"), value: money(row.outstanding) }
            ] : [])
          ]} /> : undefined} columns={[
            { title: t("退出单号"), render: (_, row) => origin(assetExitLocation(row.exitId), row.exitId, handoverFilter) ?? row.exitId },
            { title: t("退出方式"), render: (_, row) => <DataTableText primary={t(exitTypes[row.type])} secondary={t("原交接修订") + " " + row.revision} /> },
            { title: t("实际交接时间"), render: (_, row) => at(row.handedOverAt) },
            { title: t("登记时间"), render: (_, row) => at(row.recordedAt) },
            { title: t("实际交接数量"), render: (_, row) => quantity(row.quantity) },
            { title: t("本次交接后剩余"), render: (_, row) => quantity(row.remainingQuantity) },
            ...(readDepreciation ? [
              { title: t("处置净值"), render: (_: unknown, row: AssetPeriodHandover) => money(row.bookValue) },
              { title: t("处置份额残值"), render: (_: unknown, row: AssetPeriodHandover) => money(row.residual) }
            ] : []),
            { title: t("出售原价"), render: (_, row) => row.type !== "sell" ? "—" : <DataTableText primary={money(row.saleAmount)}
              secondary={row.saleTaxBasis ? t(taxes[row.saleTaxBasis]) : t("待核实")} /> },
            ...(readDepreciation ? [{ title: t("原价差额（未调税）"), render: (_: unknown, row: AssetPeriodHandover) => row.type === "sell" ? money(row.saleDifference) : "—" }] : []),
            { title: t("处置净实收"), render: (_, row) => row.type === "sell" ? money(row.netReceived) : "—" },
            { title: t("待收金额"), render: (_, row) => row.type === "sell" ? money(row.outstanding) : "—" }
          ]} />
      </>}
    </ListSection>
    <ListSection title={t("管理折旧")} extra={readDepreciation && act({ action: "depreciation", view })}>
      {valuationIssues.map(code => <Alert key={code} type="warning" title={t(accountingGap(code))}
        action={code === "depreciation_handover_changed" ? origin(assetExitLocation(), "资产退出", exitFilter)
          : openMonth(view.month, "payments", t("成本与支出"))} />)}
      {!depreciation && !valuationIssues.length && <p>{t(readDepreciation ? "暂无可读取的折旧依据" : "折旧读取受限")}</p>}
      {depreciation && <RecordDetailStack>
        <RecordFacts items={[
          { key: "expense", label: t("本期折旧"), value: money(depreciation.expense) }, { key: "impairment", label: t("减值"), value: money(depreciation.impairment) },
          { key: "accumulated", label: t("累计折旧"), value: money(depreciation.accumulated) },
          { key: "book", label: t("合计净值"), value: money(depreciation.bookValue) },
          { key: "active", label: t("在册数量"), value: quantity(depreciation.remainingQuantity) },
          { key: "remaining", label: t("在册净值"), value: money(depreciation.remainingBookValue) },
          { key: "residual", label: t("在册残值"), value: money(depreciation.remainingResidual) },
          { key: "disposed", label: t("已退出净值"), value: money(depreciation.disposedBookValue) }
        ]} />
        {unknownBookValue ? <Alert type="warning" title={t("政策起点前的交接未补算净值")}
          description={t("首次政策前交接净值待核。合计与逐月净值以原政策覆盖范围为准，后续政策只承接在册净值。")} />
          : <p className="muted">{t(depreciation.disposedBookValue === undefined
            ? "本次核对未提供分项净值，请按原政策和交接记录核对。"
            : "合计净值包含已退出份额在交接时的净值。后续政策只承接在册净值。")}</p>}
        <Table rowKey="revision" dataSource={depreciation.policies} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "revision", label: t("修订"), value: row.revision },
            { key: "start", label: t("折旧起始日"), value: row.startDate + " · " + row.timeZone, wide: true },
            { key: "months", label: t("折旧月数"), value: row.months },
            { key: "quantity", label: t("起点在册数量"), value: policyQuantity(row.quantity) },
            { key: "capital", label: t("原资本化额"), value: money(row.sourceCapital) },
            { key: "before", label: t("减值前价值"), value: money(row.before) },
            { key: "basis", label: t("计提基础"), value: money(row.basis) },
            { key: "residual", label: t("预计残值"), value: money(row.residual) },
            { key: "impairment", label: t("减值"), value: money(row.impairment) },
            { key: "recorded", label: t("登记时间"), value: at(row.recordedAt), wide: true },
            { key: "evidence", label: t("核对依据"), value: row.evidence, wide: true }
          ]} /> : undefined} columns={[
          { title: t("修订"), dataIndex: "revision" }, { title: t("折旧起始日"), render: (_, row) => row.startDate + " · " + row.timeZone },
          { title: t("折旧月数"), dataIndex: "months" }, { title: t("起点在册数量"), render: (_, row) => policyQuantity(row.quantity) },
          { title: t("原资本化额"), render: (_, row) => money(row.sourceCapital) },
          { title: t("减值前价值"), render: (_, row) => money(row.before) },
          { title: t("计提基础"), render: (_, row) => money(row.basis) },
          { title: t("预计残值"), render: (_, row) => money(row.residual) }, { title: t("减值"), render: (_, row) => money(row.impairment) },
          { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }
        ]} expandable={compact ? undefined : { expandedRowRender: row => <p>{t("核对依据")} · {row.evidence}</p> }} />
        <p className="muted">{t("数量日按每天计提折旧的在册数量累计，已交接份额从交接日停止计提。")}</p>
        <Table rowKey={row => row.month + ":" + row.revision} dataSource={depreciation.schedule} pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "month", label: t("经营月份"), value: openMonth(row.month, "investment") },
            { key: "revision", label: t("修订"), value: row.revision },
            { key: "days", label: t("计提天数 / 日历天数"), value: row.days + " / " + row.calendarDays },
            { key: "quantityDays", label: t("数量日"), value: unitDays(row.quantityDays) },
            { key: "expense", label: t("管理折旧"), value: money(row.expense) },
            { key: "impairment", label: t("减值"), value: money(row.impairment) },
            { key: "book", label: t("合计净值"), value: money(row.bookValue) }
          ]} /> : undefined} columns={[
          { title: t("经营月份"), render: (_, row) => openMonth(row.month, "investment") }, { title: t("修订"), dataIndex: "revision" },
          { title: t("计提天数 / 日历天数"), render: (_, row) => row.days + " / " + row.calendarDays },
          { title: t("数量日"), render: (_, row) => unitDays(row.quantityDays) },
          { title: t("管理折旧"), render: (_, row) => money(row.expense) }, { title: t("减值"), render: (_, row) => money(row.impairment) },
          { title: t("合计净值"), render: (_, row) => money(row.bookValue) }
        ]} />
      </RecordDetailStack>}
    </ListSection>
  </RecordDetailStack>;
  const closing = <RecordDetailStack>
    {!closed && (tabKey === "closed" || tabKey === "adjusted") && <Alert type="warning" title={t("本月尚未关期，暂无已结数据")} />}
    <ListSection title={t("关期规则")} extra={!closed && act({ action: "policy", view })}>
      {policy ? <RecordFacts items={[
        { key: "revision", label: t("修订"), value: policy.revision }, { key: "tz", label: t("时区"), value: policy.timeZone },
        { key: "close", label: t("允许办理月结"), value: t(policy.closeEnabled ? "是" : "否") },
        { key: "partial", label: t("允许明确接受缺口后关期"), value: t(policy.allowPartial ? "是" : "否") }
      ]} /> : <p>{t("尚未配置关期规则")}</p>}
      {!closed && policy?.closeEnabled && (!current.gaps.length || policy.allowPartial) && act({ action: "close", view })}
    </ListSection>
    <ListSection title={t("待调差额")} extra={<>{toggle}{act({ action: "adjust", view })}</>}>
      <AssetPeriodGapChanges view={view} reviewGap={reviewGap} />
      {view.pendingAdjustment.length ? entries(view.pendingAdjustment) : <p className="muted">{t("未列示金额调整分录")}</p>}
    </ListSection>
    <ListSection title={t("调整履历")}><Table dataSource={view.adjustments} rowKey="revision" scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
      compactRow={compact ? row => <RecordDetailStack>
        <RecordFacts items={[
          { key: "month", label: t("归属月份"), value: openMonth(row.month, "adjusted") },
          { key: "adjustment", label: t("调整月份"), value: openMonth(row.adjustmentMonth, "close") },
          { key: "revision", label: t("修订"), value: row.revision }, { key: "recorded", label: t("登记时间"), value: at(row.recordedAt) },
          { key: "entries", label: t("金额调整分录"), value: row.entries.length || t("未列示金额调整分录") }
        ]} />
        {row.entries.length ? <RecordDisclosure title={t("归属明细")}>{entries(row.entries)}</RecordDisclosure>
          : <p className="muted">{t("无金额分录的调整仍保留原修订。缺口清单按对应关期或调整版核对。")}</p>}
      </RecordDetailStack> : undefined} columns={[
      { title: t("归属月份"), render: (_, row) => openMonth(row.month, "adjusted") },
      { title: t("调整月份"), render: (_, row) => openMonth(row.adjustmentMonth, "close") }, { title: t("修订"), dataIndex: "revision" },
      { title: t("登记时间"), render: (_, row) => at(row.recordedAt) },
      { title: t("金额调整分录"), render: (_, row) => row.entries.length || t("未列示金额调整分录") }
    ]} expandable={compact ? undefined : { expandedRowRender: row => row.entries.length ? entries(row.entries)
      : <p className="muted">{t("无金额分录的调整仍保留原修订。缺口清单按对应关期或调整版核对。")}</p> }} /></ListSection>
  </RecordDetailStack>;
  return <>
    {handoverGaps.length > 0 && tab !== "preview" && <Alert type="warning" title={t("批次交接待核")}
      description={handoverGaps.map(code => t(accountingGap(code))).join(" · ")} action={lineage(view.month)} />}
    <Tabs activeKey={tab} onChange={key => { check(); change({ month: view.month, tab: key, metric: undefined, ledgerGap: undefined }); }} items={[
    { key: "preview", label: t("实时预览"), children: summary(current) },
    ...(closed ? [{ key: "closed", label: t("关期原版"), children: summary(closed) }] : []),
    ...(adjusted ? [{ key: "adjusted", label: t("含调整版"), children: summary(adjusted) }] : []),
    { key: "recorded", label: t("本月登记"), children: <RecordDetailStack>
      {losses(view.recordedCompensations)}{breakdown(view.recorded)}
    </RecordDetailStack> },
    { key: "payments", label: t("成本与支出"), children: costs },
    { key: "investment", label: t("折旧与回本"), children: investment },
    { key: "utilization", label: t("历史利用率"), children: tab === "utilization" && <UtilizationPanel context={context}
      subject={{ ...view.target, locationId: view.locationId, itemGroupId: view.itemGroupId, timeZone: view.timeZone }}
      initial={{ startAt: view.startAt, endAt: view.endAt > view.observedAt ? view.observedAt : view.endAt }} /> },
    { key: "close", label: t("月结与调整"), children: closing }
    ]} />
  </>;
}
