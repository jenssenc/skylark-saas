/** 全范围金额和缺口来自同一次授权查询，翻页只切换对象月明细。导出重核原筛选和预览版本。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { CoreList, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem,
  ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Segmented, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ASSET_REPORT_BASES, assetReportFilter, periodMonth, type AssetPeriodAmounts, type AssetPeriodTarget,
  type AssetReport, type AssetReportFilter, type AssetReportRow } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import type { RentalCatalogPageContext } from "./page-context";
import { accountingGap, accountingMetrics, gapLabels, reportBases as bases, reportTaxLabel } from "./asset-accounting-messages";
import { downloadAccounting } from "./accounting-export";

type Patch = Record<string, string | undefined>;
const capacityFailures = [
  "一次最多核对一千个经营对象、一万二千个对象月，请缩小范围",
  "一次最多核对一百个经营对象，请按地点、型号或具体对象缩小范围",
  "一次最多核对一千个经营对象，请按地点、型号或具体对象缩小范围",
  "一次最多核对一千二百个对象月，请缩小范围",
  "一次最多核对一万二千个对象月，请缩小范围"
];
function capacityFailure(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } })?.response;
  if (response?.status !== undefined && response.status !== 409) return;
  const message = response?.data?.message ?? (error instanceof Error ? error.message : undefined);
  return typeof message === "string" && capacityFailures.includes(message) ? message : undefined;
}
type ReportProps = {
  context: RentalCatalogPageContext;
  month: string;
  params: URLSearchParams;
  change(patch: Patch): void;
  navigate(target: AssetPeriodTarget, month: string, tab: string, metric?: keyof AssetPeriodAmounts,
    snapshot?: Pick<AssetReportRow, "version" | "observedAt">): void;
  check(): void;
  protect<T>(request: () => Promise<T>): Promise<T>;
};

const reportGroupKey = (group: Pick<AssetReportRow, "currency" | "taxBasis">) => JSON.stringify([group.currency, group.taxBasis]);

function matchesReport(data: AssetReport, filter: AssetReportFilter) {
  const actual = data.filter;
  return actual.kind === filter.kind && actual.fromMonth === filter.fromMonth && actual.throughMonth === filter.throughMonth
    && actual.basis === filter.basis && actual.locationId === filter.locationId && actual.itemGroupId === filter.itemGroupId
    && actual.targetId === filter.targetId && actual.gap === filter.gap && isValidTimeZone(data.timeZone) && !!data.previewToken
    && Date.parse(data.startAt) < Date.parse(data.endAt) && Number.isFinite(Date.parse(data.observedAt))
    && new Set(data.rows.map(row => row.target.id + "/" + row.month)).size === data.rows.length
    && new Set(data.groups.map(reportGroupKey)).size === data.groups.length
    && data.rows.every(row => row.target.kind === filter.kind && row.month >= filter.fromMonth && row.month <= filter.throughMonth
      && (!filter.targetId || row.target.id === filter.targetId) && (!filter.locationId || row.locationId === filter.locationId)
      && (!filter.itemGroupId || row.itemGroupId === filter.itemGroupId)
      && (!filter.gap || (filter.gap === "any" ? row.gaps.length > 0 : row.gaps.includes(filter.gap))));
}

function matchesReportPreview(preview: AssetReport, full: AssetReport) {
  const rows = new Map(full.rows.map(row => [row.target.id + "/" + row.month, row]));
  const sameRows = preview.rows.every(row => {
    const original = rows.get(row.target.id + "/" + row.month);
    return original && original.currency === row.currency && original.taxBasis === row.taxBasis && original.version === row.version;
  });
  const groups = new Map(full.groups.map(group => [reportGroupKey(group), group]));
  return sameRows && preview.groups.length === full.groups.length && preview.groups.every(group => {
    const original = groups.get(reportGroupKey(group));
    return original && original.taxBasis === group.taxBasis && original.targets === group.targets && original.periods === group.periods
      && original.incomplete === group.incomplete && (Object.keys(accountingMetrics) as Array<keyof AssetPeriodAmounts>)
        .every(key => (original.amounts[key] ?? null) === (group.amounts[key] ?? null)
          && (original.amountPeriods?.[key] ?? null) === (group.amountPeriods?.[key] ?? null));
  });
}

function readScope(params: URLSearchParams, month: string) {
  const kind = params.get("kind") ?? (params.get("type") === "lot" ? "lot" : "asset");
  const fromMonth = params.get("fromMonth") ?? month;
  const throughMonth = params.get("throughMonth") ?? month;
  const basis = params.get("basis") ?? "current";
  const page = Number(params.get("page") ?? 1), pageSize = Number(params.get("pageSize") ?? 20);
  const locationId = params.get("locationId") ?? undefined, itemGroupId = params.get("itemGroupId") ?? undefined;
  const targetId = params.get("targetId") ?? undefined, gap = params.get("gap") ?? undefined;
  const parsed = assetReportFilter.safeParse({ kind, fromMonth, throughMonth, basis, locationId, itemGroupId, targetId, gap });
  const validDates = periodMonth.safeParse(fromMonth).success && periodMonth.safeParse(throughMonth).success;
  const validRange = validDates && throughMonth >= fromMonth && dayjs(throughMonth).diff(dayjs(fromMonth), "month") < 60;
  const validPage = Number.isSafeInteger(page) && page >= 1 && page <= 100000 && Number.isSafeInteger(pageSize) && pageSize >= 1 && pageSize <= 100;
  return { kind, basis, fromMonth, throughMonth, locationId, itemGroupId, targetId, gap, page, pageSize, validDates, validRange,
    filter: validRange && validPage && parsed.success ? parsed.data : undefined };
}

export function AssetAccountingReport({ context, month, params, change, navigate, check, protect }: ReportProps) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList();
  const { api, scopeKey } = context;
  const scope = readScope(params, month);
  const { filter, page, pageSize, kind, basis, locationId, itemGroupId, targetId, gap, fromMonth, throughMonth } = scope;
  const applied = params.get("read") === "1" && !!filter;
  const update = (patch: Patch) => change({ page: undefined, read: undefined, ...patch });
  const apply = (patch: Patch = {}) => update({ kind, basis, fromMonth, throughMonth, read: "1", ...patch });
  const reset = () => update({ kind: "asset", fromMonth: month, throughMonth: month, basis: "current", gap: undefined,
    locationId: undefined, itemGroupId: undefined, targetId: undefined, pageSize: undefined });
  const has = (resource: string, action: string) => host.canAccess("rental", [{ resource, action }]);
  const catalog = has("catalog", "view") || has("catalog", "manage") || has("order", "view") || has("order", "create");
  const places = useQuery({ queryKey: ["rental-core", "report-locations", scopeKey], retry: false, gcTime: 0, enabled: has("station", "view"),
    refetchInterval: false,
    queryFn: ({ signal }) => api.locations({ signal }) });
  const products = useQuery({ queryKey: ["rental-core", "report-products", scopeKey], retry: false, gcTime: 0, enabled: catalog,
    refetchInterval: false,
    queryFn: ({ signal }) => api.itemGroups({ signal }) });
  const locations = places.isSuccess && !places.isPlaceholderData && has("station", "view") ? places.data : [];
  const items = products.isSuccess && !products.isPlaceholderData && catalog ? products.data : [];
  const place = (id: string) => locations.find(row => row.id === id)?.name ?? id;
  const product = (id: string) => items.find(row => row.id === id)?.name ?? id;
  const key = ["rental-core", "asset-report", scopeKey, filter, page, pageSize];
  const query = useQuery({ queryKey: key, enabled: applied, retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!filter) throw new Error(t("请核对经营汇总范围和版本"));
      const value = await api.assetReport({ ...filter, page, pageSize }, { signal });
      check();
      if (signal.aborted || !matchesReport(value, filter) || value.page !== page || value.pageSize !== pageSize)
        throw new Error(t("经营范围已变化"));
      return value;
    } });
  const [expired, setExpired] = useState<AssetReport>();
  const result = applied && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const data = result === expired ? undefined : result;
  const capacity = query.isError ? capacityFailure(query.error) : undefined;
  const current = useRef(data);
  useLayoutEffect(() => {
    current.current = data;
    return () => { current.current = undefined; };
  }, [data]);
  const canExport = () => data && current.current === data && data.canExport && has("asset.profit", "export");
  const download = async () => {
    check();
    if (!data || !filter || !canExport()) throw new Error(t("经营导出受限"));
    try {
      const full = await protect(() => api.exportAssetReport(filter, data.previewToken));
      check();
      if (!canExport() || !full.canExport || !matchesReport(full, filter) || full.previewToken !== data.previewToken
        || full.timeZone !== data.timeZone || full.startAt !== data.startAt || full.endAt !== data.endAt
        || full.total !== data.total || full.rows.length !== full.total || !matchesReportPreview(data, full))
        throw new Error(t("期间预览已变化，请重新核对"));
      downloadAccounting(full);
    } catch (failure) {
      if (current.current === data) setExpired(data);
      throw failure;
    }
  };
  const open = (row: AssetReportRow, tab?: string, metric?: keyof AssetPeriodAmounts) => {
    check();
    if (!data || current.current !== data || !data.rows.includes(row)) return;
    const selectedTab = tab ?? (data.filter.basis === "current" ? "preview" : data.filter.basis);
    const snapshot = selectedTab === data.filter.basis && ["closed", "adjusted"].includes(selectedTab) ? row : undefined;
    navigate(row.target, row.month, selectedTab, metric, snapshot);
  };
  const detailAmount = (row: AssetReportRow, metric: keyof AssetPeriodAmounts) => {
    const amount = row.amounts[metric];
    return amount == null ? t("待核实") : <Button type="link" title={t(accountingMetrics[metric]) + " · " + t("归属明细")}
      onClick={() => open(row, undefined, metric)}><OrderMoney value={amount} currency={row.currency} /></Button>;
  };
  const at = (date: string) => new Date(date).toLocaleString(locale, { timeZone: data?.timeZone });
  const gapOptions = new Set(Object.keys(gapLabels).filter(code => kind === "lot" || !code.startsWith("lot_")));
  for (const item of data?.gaps ?? []) gapOptions.add(item.code);
  if (gap && gap !== "any") gapOptions.add(gap);
  const issues = (row: AssetReportRow) => row.gaps.length ? row.gaps.map(code => t(accountingGap(code))).join("、") : t("完整");
  const action = (row: AssetReportRow) => <Button onClick={() => open(row)}>{t("经营核对")}</Button>;
  const pending = (row: AssetReportRow) => {
    const hasEntries = row.pending > 0;
    // 缺口变化独立于金额分录数，按服务端标记进入原关期核对。
    if (!hasEntries && !row.gaps.includes("adjustment_pending")) return "—";
    return <Button type="link" onClick={() => open(row, "close")}>
      {t(hasEntries ? "待调差额" : "核对缺口变化")}{hasEntries && " · " + row.pending}
    </Button>;
  };
  return <RecordDetailStack>
    <ListFilterBar>
      <Segmented value={kind} onChange={value => update({ kind: String(value), targetId: undefined,
        gap: value === "asset" && gap?.startsWith("lot_") ? undefined : gap })}
        options={[{ value: "asset", label: t("单件资产") }, { value: "lot", label: t("经营批次") }]} />
      <ListFilterItem label={t("起止月份")} width="dateRange" priority>
        <DatePicker.RangePicker picker="month" format="YYYY-MM" allowClear={false}
          value={scope.validDates ? [dayjs(fromMonth), dayjs(throughMonth)] : null}
          onChange={range => {
            if (range?.[0] && range[1]) update({ fromMonth: range[0].format("YYYY-MM"), throughMonth: range[1].format("YYYY-MM") });
          }} />
      </ListFilterItem>
      <ListFilterItem label={t("核对口径")}><Select aria-label={t("核对口径")} value={basis}
        options={ASSET_REPORT_BASES.map(value => ({ value, label: t(bases[value]) }))} onChange={basis => update({ basis })} /></ListFilterItem>
      <ListFilterItem label={t("待核原因")} active={!!gap} width="selectWide"><Select allowClear showSearch={{ optionFilterProp: "label" }}
        aria-label={t("待核原因")} placeholder={t("全部完整度")} value={gap} onChange={gap => update({ gap })}
        options={[{ value: "any", label: t("仅看待核") }, ...Array.from(gapOptions, value => ({ value, label: t(accountingGap(value)) }))]} /></ListFilterItem>
      <ListFilterItem label={t("当前地点")} active={!!locationId}>{locations.length
        ? <Select aria-label={t("当前地点")} value={locationId} showSearch={{ optionFilterProp: "label" }} allowClear placeholder={t("全部地点")}
            options={locations.map(row => ({ value: row.id, label: row.name }))} onChange={locationId => update({ locationId })} />
        : <Input allowClear value={locationId ?? ""} maxLength={191} aria-label={t("地点编号")} placeholder={t("地点编号")}
            onChange={event => update({ locationId: event.target.value.trim() })} />}</ListFilterItem>
      <ListFilterItem label={t("当前型号")} active={!!itemGroupId}>{items.length
        ? <Select aria-label={t("当前型号")} value={itemGroupId} allowClear showSearch={{ optionFilterProp: "label" }} placeholder={t("全部型号")}
            options={items.map(row => ({ value: row.id, label: row.name + " · " + (row.code?.trim() || row.id) }))} onChange={itemGroupId => update({ itemGroupId })} />
        : <Input allowClear value={itemGroupId ?? ""} maxLength={191} aria-label={t("型号编号")} placeholder={t("型号编号")}
            onChange={event => update({ itemGroupId: event.target.value.trim() })} />}</ListFilterItem>
      <ListFilterItem width="search" label={t("对象编号")} active={!!targetId}><Input aria-label={t("对象编号")} placeholder={t("对象编号")}
        allowClear maxLength={191} value={targetId ?? ""} onChange={event => update({ targetId: event.target.value.trim() })} /></ListFilterItem>
      <Button onClick={reset}>{t("清除筛选")}</Button>
      {!applied && <Button type="primary" disabled={!filter} onClick={() => apply()}>{t("查询")}</Button>}
    </ListFilterBar>
    {!filter && <Alert type="warning" title={t(scope.validRange ? "请核对经营汇总范围和版本" : "起止月份须按顺序选择，最多60个月")} />}
    {kind === "lot" && !targetId && <p className="muted">{t("期间汇总包含相关历史批次。按批次编号单查可核对该批完整记录及承接份额。")}</p>}
    {basis === "adjusted" && <p className="muted">{t("取最后一次调整版，无调整时取关期原版，未结月份列为待核。")}</p>}
    {result && expired === result && <Alert type="warning" title={t("请重新读取汇总后再导出")} action={
      <ActionButton label={t("刷新")} onAction={async () => { await query.refetch({ throwOnError: true }); setExpired(undefined); }} />} />}
    {applied && capacity && <Alert type="warning" title={t(capacity)}
      description={t("可按月份、地点、型号或对象编号缩小范围后重新查询。")} />}
    {data && <>
      <ListSection title={t("全筛选汇总")} extra={data.canExport && has("asset.profit", "export") &&
        <ActionButton variant="secondary" label={t("导出全部明细")} onAction={download} />}>
        <RecordFacts items={[
          { key: "months", label: t("经营期间"), value: data.filter.fromMonth + " — " + data.filter.throughMonth },
          { key: "range", label: t("含起不含止"), value: at(data.startAt) + " — " + at(data.endAt) },
          { key: "at", label: t("截至时点"), value: at(data.observedAt) + " · " + data.timeZone },
          { key: "rows", label: t("对象月数"), value: data.total },
          { key: "basis", label: t("核对口径"), value: t(bases[data.filter.basis]) },
          { key: "kind", label: t("经营对象"), value: [t(kind === "lot" ? "经营批次" : "单件资产"), targetId].filter(Boolean).join(" · ") },
          { key: "place", label: t("当前地点"), value: locationId ? place(locationId) : t("全部地点") },
          { key: "product", label: t("当前型号"), value: itemGroupId ? product(itemGroupId) : t("全部型号") },
          { key: "gap", label: t("待核原因"), value: gap ? t(gap === "any" ? "仅看待核" : accountingGap(gap)) : t("全部完整度") }
        ]} />
        {!!data.groups.length && <>
          <p className="muted">{t("金额按有值对象月合计，核清情况请结合全组待核数和原件核对。")}</p>
          <ReportGroups report={data} compact={compact} />
        </>}
      </ListSection>
      {!!data.gaps.length && <ListSection title={t("按待核原因筛选前的对象月数")}>
        {data.gaps.map(item => <Button key={item.code} type="link" onClick={() => apply({ gap: item.code })}>
          {t(accountingGap(item.code))} · {item.count}</Button>)}
      </ListSection>}
    </>}
    {applied && <CoreList<AssetReportRow> queryKey={key} query={{ ...query, data }} rowKey={row => row.target.id + "/" + row.month} toolbarAction={toggle}
      pagination={{ offset: (page - 1) * pageSize, limit: pageSize, onChange: (offset, limit) => {
        const size = Math.min(limit, 100);
        change({ page: String(size === pageSize ? Math.floor(offset / size) + 1 : 1), pageSize: String(size) });
      } }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "subject", label: t("经营对象"), value: row.label + " · " + row.target.id, wide: true },
        { key: "period", label: t("经营月份"), value: row.month + " · " + (row.version == null ? t("未关期") : t("版本") + " " + row.version) },
        { key: "place", label: t("当前地点"), value: place(row.locationId) + " · " + product(row.itemGroupId) },
        { key: "tax", label: t("税口径"), value: row.currency + " · " + t(reportTaxLabel(row.taxBasis)) },
        { key: "observed", label: t("截至时点"), value: at(row.observedAt) },
        { key: "rent", label: t("归属租金"), value: detailAmount(row, "rent") },
        { key: "amount", label: t("经营贡献"), value: detailAmount(row, "contribution") },
        { key: "after", label: t("折旧后贡献"), value: detailAmount(row, "afterDepreciation") },
        { key: "cash", label: t("经营净现金贡献"), value: detailAmount(row, "netCash") },
        { key: "gaps", label: t("待核原因"), value: issues(row) },
        { key: "pending", label: t("关期差异"), value: pending(row) }, { key: "open", label: t("操作"), value: action(row) }
      ]} /> : undefined}
      columns={[
        { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.label} secondary={row.target.id} /> },
        { title: t("经营月份"), render: (_, row) => <DataTableText primary={row.month} secondary={row.version == null ? t("未关期") : t("版本") + " " + row.version} /> },
        { title: t("当前型号"), render: (_, row) => <DataTableText primary={product(row.itemGroupId)} secondary={place(row.locationId)} /> },
        { title: t("税口径"), render: (_, row) => row.currency + " · " + t(reportTaxLabel(row.taxBasis)) },
        { title: t("归属租金"), render: (_, row) => detailAmount(row, "rent") },
        { title: t("经营贡献"), render: (_, row) => detailAmount(row, "contribution") },
        { title: t("折旧后贡献"), render: (_, row) => detailAmount(row, "afterDepreciation") },
        { title: t("经营净现金贡献"), render: (_, row) => detailAmount(row, "netCash") },
        { title: t("待核原因"), render: (_, row) => issues(row) }, { title: t("关期差异"), render: (_, row) => pending(row) },
        { title: t("截至时点"), render: (_, row) => at(row.observedAt) }, { title: t("操作"), render: (_, row) => action(row) }
      ]} />}
  </RecordDetailStack>;
}

function ReportGroups({ report, compact }: { report: AssetReport; compact: boolean }) {
  const { t } = useLocale();
  // 覆盖数沿同版全筛选统计，旧结果缺省时保留待核。
  const amount = (group: AssetReport["groups"][number], metric: keyof AssetPeriodAmounts) => <DataTableText
    primary={group.amounts[metric] == null ? t("待核实") : <OrderMoney value={group.amounts[metric]} currency={group.currency} />}
    secondary={<>{t("有值 {count} / 全组 {total} 对象月", { count: group.amountPeriods?.[metric] ?? t("待核实"), total: group.periods })}<br />
      {t("全组待核 {count} 对象月", { count: group.incomplete })}</>} />;
  const details = (group: AssetReport["groups"][number]) => <RecordFacts items={[
    { key: "currency", label: t("币种"), value: group.currency },
    { key: "tax", label: t("税口径"), value: t(reportTaxLabel(group.taxBasis)) },
    ...Object.entries(accountingMetrics).map(([key, label]) => ({
      key, label: t(label), value: amount(group, key as keyof AssetPeriodAmounts)
    }))
  ]} />;
  return <Table dataSource={report.groups} rowKey={reportGroupKey} pagination={false}
    compactRow={compact ? group => <RecordDetailStack>
      <RecordFacts items={[
        { key: "currency", label: t("币种"), value: group.currency },
        { key: "tax", label: t("税口径"), value: t(reportTaxLabel(group.taxBasis)) },
        { key: "targets", label: t("对象数"), value: group.targets },
        { key: "periods", label: t("对象月数"), value: group.periods },
        { key: "incomplete", label: t("待核对象月数"), value: group.incomplete },
        ...(["rent", "contribution", "afterDepreciation", "netCash"] as const).map(key => ({
          key, label: t(accountingMetrics[key]), value: amount(group, key)
        }))
      ]} />
      <RecordDisclosure title={t("核对全部金额")}>{details(group)}</RecordDisclosure>
    </RecordDetailStack> : undefined}
    scroll={{ x: "max-content" }} columns={[
      { title: t("币种"), dataIndex: "currency" }, { title: t("税口径"), render: (_, row) => t(reportTaxLabel(row.taxBasis)) },
      { title: t("对象数"), dataIndex: "targets" }, { title: t("对象月数"), dataIndex: "periods" },
      { title: t("待核对象月数"), dataIndex: "incomplete" },
      { title: t("归属租金"), render: (_, group) => amount(group, "rent") },
      { title: t("经营贡献"), render: (_, group) => amount(group, "contribution") },
      { title: t("折旧后贡献"), render: (_, group) => amount(group, "afterDepreciation") },
      { title: t("经营净现金贡献"), render: (_, group) => amount(group, "netCash") }
    ]} expandable={compact ? undefined : { expandedRowRender: details }} />;
}
