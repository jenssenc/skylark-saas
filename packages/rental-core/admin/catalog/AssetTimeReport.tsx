/** 历史利用率按服务端同一快照翻页、钻取和导出。数量时长保留原单位，经营成绩、覆盖与缺口均来自服务端。 */
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { CoreList, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableStatus, DataTableText, DatePicker, Drawer, Input, ListFilterBar, ListFilterItem,
  ListSection, RecordDetailStack, RecordFacts, Segmented, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ASSET_TIME_KINDS, RentalInventoryMode, assetTimeFilter, periodMonth, type AssetTimeFilter, type AssetTimeReport,
  type AssetTimeReportRow, type AssetTimeSummary, type AssetTimeVersion } from "@rental-os/rental-core";
import { businessDateKey, isValidTimeZone } from "@rental-os/rental-core/business-day";
import type { RentalCatalogPageContext } from "./page-context";
import { canReadUtilization, primaryDurations, sameUtilizationTarget, useUtilizationDuration, UtilizationDetails, utilizationIssues,
  utilizationRate, utilizationStates, UtilizationTimes } from "./UtilizationPanel";
import { downloadAccounting } from "./accounting-export";

type Props = {
  context: RentalCatalogPageContext;
  timeZone?: string;
  check(): void;
  protect<T>(read: () => Promise<T>): Promise<T>;
};
type Group = AssetTimeReport["groups"][number];
const kinds = { asset: "单件资产", lot: "经营批次", stock: "数量池" };
const timeHints = {
  asset: "按交接记录核对当时所在地点。",
  lot: "包含期间内曾生效的原批次和拆并后的批次。",
  stock: "数量池按同一型号和地点核对，须选择地点。",
};
const changedReport = "历史利用率的范围或来源已变化，请重新查询";
const reportFailures = [changedReport, "请核对历史利用率的型号、地点、月份和原查询版本", "当前范围内没有此库存类型的型号或地点",
  "请选择截至当前营业月的一至六十个月", "一次最多核对一百个历史对象，请缩小范围", "一次最多核对一千二百个对象月，请缩小范围",
  "一次最多核对一千个历史对象，请缩小范围", "一次最多核对一万二千个对象月，请缩小范围",
  "原经营时间明细不完整", "经营时间原件与查询范围不符"];

function reportFailure(error: unknown) {
  const response = (error as { response?: { data?: { message?: unknown } } })?.response;
  const reason = response?.data?.message ?? (error instanceof Error ? error.message : undefined);
  return typeof reason === "string" && reportFailures.includes(reason) ? reason : undefined;
}

export function AssetTimeReportPanel({ month, params, change, ...props }: Props & {
  month: string; params: URLSearchParams; change(patch: Record<string, string | undefined>): void;
}) {
  const { context, timeZone } = props;
  const { t } = useLocale(), host = useCorePageHost();
  const currentMonth = timeZone ? businessDateKey(new Date().toISOString(), timeZone).slice(0, 7) : undefined;
  const initial = currentMonth && month > currentMonth ? currentMonth : month;
  const defaults: AssetTimeFilter = { kind: "asset", itemGroupId: "", fromMonth: initial, throughMonth: initial };
  const parameter = (key: string) => params.getAll(key).length === 1 ? params.get(key) || undefined : undefined;
  const draft: AssetTimeFilter = {
    kind: (["asset", "lot", "stock"] as const).find(kind => kind === parameter("timeKind")) ?? "asset",
    itemGroupId: parameter("timeItem") ?? "", locationId: parameter("timeLocation"),
    fromMonth: parameter("timeFromMonth") ?? initial, throughMonth: parameter("timeThroughMonth") ?? initial
  };
  // 返回只还原条件。用户重新查询后，分页和钻取仍绑定本次受权快照。
  const [run, setRun] = useState<{ filter: string; id: number }>();
  const fingerprint = JSON.stringify(draft), applied = run?.filter === fingerprint;
  const { kind, itemGroupId, locationId, fromMonth, throughMonth } = draft;
  const update = (patch: Partial<AssetTimeFilter>) => {
    setRun(undefined);
    const next = { ...draft, ...patch };
    change({ timeKind: next.kind, timeItem: next.itemGroupId, timeLocation: next.locationId,
      timeFromMonth: next.fromMonth, timeThroughMonth: next.throughMonth });
  };
  const placesAllowed = host.canAccess("rental", [{ resource: "station", action: "view" }]);
  const readable = !!context.scopeKey && context.scopeKey === context.currentScopeKey() && canReadUtilization(host);
  const places = useQuery({ queryKey: ["rental-core", "report-locations", context.scopeKey], enabled: readable && placesAllowed,
    retry: false, refetchInterval: false, gcTime: 0, queryFn: ({ signal }) => context.api.locations({ signal }) });
  const products = useQuery({ queryKey: ["rental-core", "report-products", context.scopeKey], enabled: readable,
    retry: false, refetchInterval: false, gcTime: 0, queryFn: ({ signal }) => context.api.itemGroups({ signal }) });
  if (!readable) return <Alert type="warning" title={t("经营读取受限")} />;
  const inventory = kind === "asset" ? RentalInventoryMode.Serialized : RentalInventoryMode.Quantity;
  const items = products.isSuccess && !products.isPlaceholderData ? products.data.filter(item => item.inventoryMode === inventory) : [];
  const locations = placesAllowed && places.isSuccess && !places.isPlaceholderData ? places.data : [];
  const item = items.find(row => row.id === itemGroupId), location = locations.find(row => row.id === locationId);
  const validMonths = periodMonth.safeParse(fromMonth).success && periodMonth.safeParse(throughMonth).success;
  const validRange = validMonths && fromMonth <= throughMonth && dayjs(throughMonth).diff(dayjs(fromMonth), "month") < 60
    && (!currentMonth || throughMonth <= currentMonth);
  const filter = validRange && (kind !== "stock" || locationId) ? assetTimeFilter.safeParse(draft).data : undefined;
  const submit = () => { if (filter) setRun(value => ({ filter: fingerprint, id: (value?.id ?? 0) + 1 })); };
  const placeLabel = t(kind === "asset" ? "历史地点" : "地点");
  return <RecordDetailStack>
    <ListFilterBar>
      <Segmented value={kind} options={Object.entries(kinds).map(([value, label]) => ({ value, label: t(label) }))}
        onChange={value => update({ kind: value as AssetTimeFilter["kind"],
          itemGroupId: (value === "asset") === (kind === "asset") ? itemGroupId : "" })} />
      <ListFilterItem label={t("起止月份")} width="dateRange" priority>
        <DatePicker.RangePicker picker="month" format="YYYY-MM" allowClear={false} value={validMonths ? [dayjs(fromMonth), dayjs(throughMonth)] : null}
          disabledDate={date => !!currentMonth && date.format("YYYY-MM") > currentMonth}
          onChange={range => {
            if (range?.[0] && range[1]) update({ fromMonth: range[0].format("YYYY-MM"), throughMonth: range[1].format("YYYY-MM") });
          }} />
      </ListFilterItem>
      <ListFilterItem label={t("型号")} active={!!itemGroupId} width="selectWide" priority>
        {items.length || products.isLoading ? <Select allowClear loading={products.isLoading} aria-label={t("型号")} value={itemGroupId || undefined}
          placeholder={t("请选择型号")} showSearch={{ optionFilterProp: "label" }} onChange={value => update({ itemGroupId: value ?? "" })}
          options={items.map(row => ({ value: row.id, label: [row.name, row.code, row.status === "disabled" && t("已停用")].filter(Boolean).join(" · ") }))} />
          : <Input allowClear maxLength={191} aria-label={t("型号编号")} placeholder={t("型号编号")} value={itemGroupId}
              onChange={event => update({ itemGroupId: event.target.value.trim() })} />}
      </ListFilterItem>
      <ListFilterItem label={placeLabel} active={!!locationId} priority={kind === "stock"}>
        {locations.length || places.isLoading ? <Select allowClear loading={places.isLoading} aria-label={placeLabel} value={locationId}
          placeholder={t(kind === "stock" ? "请选择地点" : "全部地点")} showSearch={{ optionFilterProp: "label" }}
          options={locations.map(row => ({ value: row.id, label: row.name }))} onChange={locationId => update({ locationId })} />
          : <Input allowClear maxLength={191} aria-label={t("地点编号")} placeholder={t("地点编号")} value={locationId ?? ""}
              onChange={event => update({ locationId: event.target.value.trim() || undefined })} />}
      </ListFilterItem>
      <Button onClick={() => update({ ...defaults, locationId: undefined })}>{t("清除筛选")}</Button>
      <Button type="primary" disabled={!filter} onClick={submit}>{t(applied ? "重新查询" : "查询")}</Button>
    </ListFilterBar>
    <p className="muted">{timeZone && timeZone + " · "}{t(timeHints[kind])}</p>
    {!validRange && <Alert type="warning" title={t("请选择截至当前营业月的一至六十个月")} />}
    {applied && run && filter && <TimeResults key={run.id} {...props} filter={filter} itemName={item?.name ?? itemGroupId}
      placeName={location?.name ?? locationId ?? t("全部地点")} />}
  </RecordDetailStack>;
}

function rowKey({ target, month }: AssetTimeReportRow) {
  const id = target.kind === "asset" ? target.assetId : target.kind === "lot" ? target.lotId : target.locationId;
  return JSON.stringify([target.kind, id, month]);
}

function matchesReport(data: AssetTimeReport, filter: AssetTimeFilter, version?: AssetTimeVersion) {
  const actual = data.filter;
  if (actual.kind !== filter.kind || actual.itemGroupId !== filter.itemGroupId || actual.locationId !== filter.locationId
    || actual.fromMonth !== filter.fromMonth || actual.throughMonth !== filter.throughMonth || !data.previewToken
    || !data.timeZone || !isValidTimeZone(data.timeZone) || !(Date.parse(data.startAt) < Date.parse(data.endAt))
    || !(Date.parse(data.endAt) <= Date.parse(data.observedAt)) || !Number.isSafeInteger(data.total) || data.total < 0
    || (version && (version.previewToken !== data.previewToken || version.observedAt !== data.observedAt))) return false;
  const inRange = (row: AssetTimeSummary) => Date.parse(row.startAt) >= Date.parse(data.startAt)
    && Date.parse(row.endAt) <= Date.parse(data.endAt) && Date.parse(row.startAt) < Date.parse(row.endAt);
  const inMonths = (month: string) => month >= filter.fromMonth && month <= filter.throughMonth;
  const units = new Set(data.groups.filter(group => group.month === null).map(group => group.unit));
  return new Set(data.rows.map(rowKey)).size === data.rows.length
    && data.groups.every(group => inRange(group) && units.has(group.unit) && (group.month === null
      ? group.startAt === data.startAt && group.endAt === data.endAt : inMonths(group.month)))
    && data.rows.every(row => {
      const { target } = row;
      if (filter.kind !== target.kind || !inRange(row) || !inMonths(row.month) || !units.has(row.unit)) return false;
      if (target.kind === "stock") return target.itemGroupId === filter.itemGroupId && target.locationId === filter.locationId;
      return target.kind === "lot" ? !!target.lotId : !!target.assetId && target.locationId === filter.locationId;
    });
}

/** 页内序号按服务端原顺序定位。明细、回读行与用户点选的行须指向同一对象、期间和度量。 */
function verifiedDetail(snapshot: AssetTimeReport, result: AssetTimeReport, detailRow: number) {
  const expected = snapshot.rows[detailRow - 1], row = result.rows[detailRow - 1], detail = result.detail;
  if (!expected || !row || !detail || !matchesReport(result, snapshot.filter, snapshot)
    || result.page !== snapshot.page || result.pageSize !== snapshot.pageSize || result.total !== snapshot.total
    || result.rows.length !== snapshot.rows.length || result.timeZone !== snapshot.timeZone
    || result.startAt !== snapshot.startAt || result.endAt !== snapshot.endAt
    || row.month !== expected.month || row.label !== expected.label || detail.timeZone !== snapshot.timeZone
    || detail.window.asOf !== snapshot.observedAt || !Array.isArray(detail.slices) || !detail.slices.length
    || !Array.isArray(detail.sources) || !Array.isArray(detail.gaps) || row.overlap !== expected.overlap
    || detail.slices.some(slice => slice.overlap) !== expected.overlap)
    throw new Error(changedReport);
  const reasons = new Set(detail.gaps.map(gap => gap.reason));
  if (row.issues.length !== expected.issues.length || reasons.size !== expected.issues.length
    || expected.issues.some(reason => !reasons.has(reason) || !row.issues.includes(reason))) throw new Error(changedReport);
  for (const value of [row, detail]) {
    const range = "window" in value ? value.window : value;
    if (!sameUtilizationTarget(value.target, expected.target) || range.startAt !== expected.startAt || range.endAt !== expected.endAt
      || value.unit !== expected.unit || value.status !== expected.status || value.coveredMillis !== expected.coveredMillis
      || value.rawPercent !== expected.rawPercent || value.utilizationPercent !== expected.utilizationPercent
      || value.quantityMillis.idle !== expected.quantityMillis.idle
      || ASSET_TIME_KINDS.some(key => value.quantityMillis[key] !== expected.quantityMillis[key])) throw new Error(changedReport);
  }
  return detail;
}

function TimeResults({ context, filter, itemName, placeName, timeZone, check, protect }: Props & {
  filter: AssetTimeFilter; itemName: string; placeName: string;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList(), duration = useUtilizationDuration();
  const { api, scopeKey } = context;
  const [page, setPage] = useState<{ number: number; size: number; version?: AssetTimeVersion }>({ number: 1, size: 20 });
  const [selection, setSelection] = useState<{ snapshot: AssetTimeReport; detailRow: number }>();
  const [expired, setExpired] = useState(false);
  // 只在当前页签的内存中保留版本。新查询、新身份和切换筛选都不能接续先前的翻页或导出。
  const key = ["rental-core", "time-report", scopeKey, useId(), filter, page.number, page.size, page.version?.observedAt];
  const canRead = () => !!scopeKey && context.currentScopeKey() === scopeKey && canReadUtilization(host);
  const query = useQuery({ queryKey: key, enabled: canRead() && !expired, retry: false, gcTime: 0,
    refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false, refetchInterval: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const value = await protect(() => api.assetTimeReport({ ...filter, page: page.number, pageSize: page.size, ...page.version }, { signal }));
      if (signal.aborted || !canRead() || !matchesReport(value, filter, page.version) || value.page !== page.number
        || value.pageSize !== page.size || value.rows.length !== Math.min(page.size, Math.max(0, value.total - (page.number - 1) * page.size)))
        throw new Error(changedReport);
      return value;
    } });
  const data = !expired && query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData && canRead() ? query.data : undefined;
  const active = useRef(data);
  const selected = selection && selection.snapshot === data ? data.rows[selection.detailRow - 1] : undefined;
  const detailQuery = useQuery({ queryKey: [...key, "detail", selection?.snapshot.observedAt, selection?.detailRow],
    enabled: !!selected && canRead(), retry: false, gcTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false,
    refetchOnReconnect: false, refetchInterval: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!selection || !canRead() || active.current !== selection.snapshot) throw new Error(changedReport);
      const { snapshot, detailRow } = selection;
      const { page, pageSize, observedAt, previewToken } = snapshot;
      const result = await protect(() => api.assetTimeReport({ ...snapshot.filter, observedAt, previewToken, page, pageSize, detailRow }, { signal }));
      if (signal.aborted || !canRead() || active.current !== snapshot) throw new Error(changedReport);
      return verifiedDetail(snapshot, result, detailRow);
    } });
  const detail = selected && detailQuery.isSuccess && !detailQuery.isPlaceholderData && detailQuery.fetchStatus === "idle" ? detailQuery.data : undefined;
  const invalidDetail = !!selection && (!selected || detailQuery.isError);
  useLayoutEffect(() => {
    active.current = invalidDetail ? undefined : data;
    return () => { active.current = undefined; };
  }, [data, invalidDetail]);
  const canExport = () => data?.canExport && canRead() && host.canAccess("rental", [{ resource: "asset.profit", action: "export" }]);
  const download = async () => {
    check();
    if (!data || active.current !== data || !canExport()) throw new Error(t("经营导出受限"));
    try {
      const full = await protect(() => api.exportAssetTimeReport(filter, { observedAt: data.observedAt, previewToken: data.previewToken }));
      check();
      if (active.current !== data || !canExport() || !full.canExport || !matchesReport(full, filter, data)
        || full.total !== data.total || full.rows.length !== full.total || full.timeZone !== data.timeZone
        || full.startAt !== data.startAt || full.endAt !== data.endAt) {
        if (active.current === data) setExpired(true);
        throw new Error(t("历史利用率的范围或来源已变化，请重新查询"));
      }
      downloadAccounting(full);
    } catch (error) {
      if (active.current === data && (error as { response?: { status?: number } })?.response?.status === 409) setExpired(true);
      throw error;
    }
  };
  const refusal = reportFailure(query.error);
  if (expired || refusal) return <Alert type="warning" title={t(refusal ?? changedReport)} />;
  if (invalidDetail) return <Alert type="warning"
    title={t(!selected || reportFailure(detailQuery.error) ? changedReport : "原区间明细暂时无法核对，请重新查询。")} />;
  const at = (instant: string) => new Date(instant).toLocaleString(locale, { timeZone: data?.timeZone });
  const interval = (row: Pick<AssetTimeSummary, "startAt" | "endAt">) => at(row.startAt) + " — " + at(row.endAt);
  const label = (row: AssetTimeReportRow) => row.target.kind === "stock" ? itemName : row.label;
  const identity = ({ target }: AssetTimeReportRow) => target.kind === "asset" ? target.assetId : target.kind === "lot" ? target.lotId : placeName;
  const detailButton = (row: AssetTimeReportRow) => <Button onClick={() => {
    check();
    if (!data || active.current !== data || !canRead()) return;
    const detailRow = data.rows.indexOf(row) + 1;
    if (detailRow === 0) return setExpired(true);
    setSelection({ snapshot: data, detailRow });
  }}>{t("核对区间")}</Button>;
  const issues = (row: AssetTimeSummary) => row.issues.map(code => t(utilizationIssues[code])).join(locale === "en-US" ? ", " : "、") || "—";
  const rate = (row: AssetTimeSummary) => utilizationRate(row) ?? t(row.status === "not_applicable" ? "不适用" : "无法计算");
  const status = (row: AssetTimeSummary) => <DataTableStatus variant="soft" tone={statusTones[row.status]}>{t(utilizationStates[row.status])}</DataTableStatus>;
  const unit = (row: AssetTimeSummary) => t("按{unit}累计", { unit: row.unit });
  const durationColumns = primaryDurations.map(({ key, label }) => ({
    title: t(label), render: (_: unknown, row: AssetTimeSummary) => duration(row.quantityMillis[key])
  }));
  const summary = (row: Group) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "period", label: t("含起不含止"), value: interval(row), wide: true },
      { key: "overlap", label: t("区间重叠"), value: t(row.overlap ? "是" : "否") },
      { key: "gaps", label: t("待核原因"), value: issues(row) }
    ]} />
    <UtilizationTimes data={row} />
  </RecordDetailStack>;
  const groupRow = (group: Group) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "period", label: t("经营月份"), value: group.month ?? t("整段汇总") },
      { key: "unit", label: t("单位"), value: unit(group) }, { key: "rate", label: t("在册利用率"), value: rate(group) },
      { key: "status", label: t("历史覆盖"), value: status(group) }, { key: "targets", label: t("经营对象数"), value: group.targets },
      { key: "incomplete", label: t("待核对象月数"), value: group.incomplete }
    ]} />
    {summary(group)}
  </RecordDetailStack>;
  return <RecordDetailStack>
    {query.isError && page.version && <Alert type="warning" title={t("无法继续读取原查询版本，请重试或重新查询。")} />}
    {data && <ListSection title={t("按单位汇总")} extra={<>{toggle}{canExport() && <ActionButton variant="secondary" label={t("导出全部明细")} onAction={download} />}</>}>
      <RecordFacts items={[
        { key: "kind", label: t("经营对象"), value: t(kinds[filter.kind]) }, { key: "item", label: t("型号"), value: itemName },
        { key: "location", label: t(filter.kind === "asset" ? "历史地点" : "地点"), value: placeName },
        { key: "range", label: t("起止月份"), value: filter.fromMonth + " — " + filter.throughMonth },
        { key: "interval", label: t("含起不含止"), value: interval(data), wide: true },
        { key: "observed", label: t("截至时点"), value: at(data.observedAt) + " · " + data.timeZone },
        { key: "total", label: t("对象月数"), value: data.total },
      ]} />
      {timeZone && timeZone !== data.timeZone && <Alert type="warning" title={t("营业时区已变化，请按汇总所示时区核对。")} />}
      <p className="muted">{t("在册、实际出租和可证闲置按数量累计。历史覆盖时长只计有据的时段。")}</p>
      {!!data.groups.length && <Table<Group> dataSource={data.groups} rowKey={group => JSON.stringify([group.unit, group.month])}
        pagination={{ pageSize: 12 }} scroll={{ x: "max-content" }} compactRow={compact ? groupRow : undefined}
        expandable={compact ? undefined : { expandedRowRender: summary }} columns={[
          { title: t("经营月份"), render: (_, group) => group.month ?? t("整段汇总") }, { title: t("单位"), render: (_, group) => unit(group) },
          { title: t("在册利用率"), render: (_, group) => rate(group) }, { title: t("历史覆盖"), render: (_, group) => status(group) },
          { title: t("经营对象数"), dataIndex: "targets" }, { title: t("待核对象月数"), dataIndex: "incomplete" },
          ...durationColumns,
          { title: t("区间重叠"), render: (_, group) => t(group.overlap ? "是" : "否") },
          { title: t("待核原因"), render: (_, group) => issues(group) },
        ]} />}
    </ListSection>}
    <CoreList<AssetTimeReportRow> queryKey={key} query={{ ...query, data }} rowKey={rowKey}
      pagination={{ offset: (page.number - 1) * page.size, limit: page.size, onChange: (offset, limit) => {
        if (!data || active.current !== data || !canRead()) return;
        setSelection(undefined);
        const size = Math.min(100, limit);
        setPage({ number: page.size === size ? Math.floor(offset / size) + 1 : 1, size,
          version: { observedAt: data.observedAt, previewToken: data.previewToken } });
      } }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "target", label: t("经营对象"), value: label(row) + " · " + identity(row), wide: true },
        { key: "month", label: t("经营月份"), value: row.month }, { key: "unit", label: t("单位"), value: unit(row) },
        { key: "status", label: t("历史覆盖"), value: status(row) }, { key: "rate", label: t("在册利用率"), value: rate(row) },
        ...primaryDurations.map(({ key, label }) => ({ key, label: t(label), value: duration(row.quantityMillis[key]) })),
        { key: "covered", label: t("历史覆盖时长"), value: duration(row.coveredMillis) },
        { key: "raw", label: t("原始比值"), value: rawRate(row) }, { key: "overlap", label: t("区间重叠"), value: t(row.overlap ? "是" : "否") },
        { key: "issues", label: t("待核原因"), value: issues(row) }, { key: "action", label: t("操作"), value: detailButton(row) }
      ]} /> : undefined}
      columns={[
        { title: t("经营对象"), render: (_, row) => <DataTableText primary={label(row)} secondary={identity(row)} /> },
        { title: t("经营月份"), dataIndex: "month" }, { title: t("单位"), render: (_, row) => unit(row) },
        { title: t("在册利用率"), render: (_, row) => rate(row) }, { title: t("历史覆盖"), render: (_, row) => status(row) },
        ...durationColumns,
        { title: t("历史覆盖时长"), render: (_, row) => duration(row.coveredMillis) },
        { title: t("区间重叠"), render: (_, row) => t(row.overlap ? "是" : "否") },
        { title: t("原始比值"), render: (_, row) => rawRate(row) }, { title: t("待核原因"), render: (_, row) => issues(row) },
        { title: t("操作"), render: (_, row) => detailButton(row) },
      ]} />
    {selected && data && <Drawer open destroyOnHidden size={880} title={t("核对区间")}
      headerDescription={[label(selected), identity(selected), selected.month].join(" · ")} onClose={() => setSelection(undefined)}>
      <QueryState loading={!detail}>
        {detail && <RecordDetailStack>
          <RecordFacts items={[
            { key: "place", label: t(filter.kind === "asset" ? "历史地点" : "地点"), value: placeName },
            { key: "model", label: t("型号"), value: itemName },
            { key: "overlap", label: t("区间重叠"), value: t(selected.overlap ? "是" : "否") },
            { key: "gaps", label: t("待核原因"), value: issues(selected) }
          ]} />
          <UtilizationDetails data={detail} report canRead={() => canRead() && active.current === data} />
        </RecordDetailStack>}
      </QueryState>
    </Drawer>}
  </RecordDetailStack>;
}

const statusTones = { complete: "success", partial: "warning", missing: "warning", not_applicable: "neutral", conflict: "error" } as const;
function rawRate(row: AssetTimeReportRow) {
  return row.rawPercent == null ? "—" : row.rawPercent + "%";
}
