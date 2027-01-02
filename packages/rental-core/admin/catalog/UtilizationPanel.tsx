/** 数量时长按原单位累计，覆盖时长只计有据区间。保留毫秒原值，不把未覆盖时间推作闲置。 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DatePicker, Drawer, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts, Segmented, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ASSET_TIME_KINDS, type AssetTimeFact, type AssetTimeGapReason, type AssetUtilization, type AssetUtilizationQuery,
  type AssetUtilizationView, type RentalStockBalance } from "@rental-os/rental-core";
import { businessDateKey, businessInstantAt, isValidTimeZone } from "@rental-os/rental-core/business-day";
import { businessDateBinding, businessInstantValid } from "../business-date";
import type { RentalCatalogPageContext } from "./page-context";
import { RENTAL_CATALOG_PAGES } from "./pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";

const labels = { registered: "在册", rented: "实际出租", reserved: "预占", buffer: "周转缓冲", maintenance: "养护", control: "管控", transit: "在途", disabled: "停用", idle: "可证闲置" };
const states = { complete: "完整", missing: "缺失", partial: "部分覆盖", conflict: "有冲突", not_applicable: "不适用" };
const issues: Record<AssetTimeGapReason, string> = {
  activation_missing: "启用时间缺失", status_missing: "状态历史缺失", location_missing: "地点缺失", ledger_missing: "库存流水缺失",
  pickup_missing: "取货依据缺失", return_missing: "归还依据缺失", lot_untraced: "无法追溯批次", reservation_missing: "预约依据缺失",
  history_missing: "历史记录缺失", scope_limited: "范围受限", ledger_conflict: "库存流水冲突", source_conflict: "来源冲突",
  over_capacity: "超出在册数量", overlapping_rent: "出租区间重叠"
};
export { states as utilizationStates, issues as utilizationIssues };

export const primaryDurations = [
  { key: "rented", label: "实际出租数量时长" },
  { key: "registered", label: "在册数量时长" },
  { key: "idle", label: "可证闲置时长" }
] as const;
const measures = [...primaryDurations, ...ASSET_TIME_KINDS.filter(key => key !== "registered" && key !== "rented")
  .map(key => ({ key, label: labels[key] }))];
type Duration = string | number | null;

function millis(value: Duration) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  return value !== null && /^\d+$/.test(value) ? BigInt(value) : undefined;
}

/** 数量毫秒可超过安全整数。只对展示用的长时段取整，短时段保留到千分之一秒。 */
export function useUtilizationDuration() {
  const { t, locale } = useLocale();
  return (value: Duration) => {
    const ms = millis(value);
    if (ms === undefined) return t("待核实");
    if (ms < 3600000n) {
      const minutes = ms / 60000n;
      const seconds = Number(ms % 60000n) / 1000;
      return [minutes > 0n && t("{n} 分钟", { n: Number(minutes) }),
        (seconds > 0 || ms === 0n) && t("{n} 秒", { n: seconds.toLocaleString(locale, { maximumFractionDigits: 3 }) })]
        .filter(Boolean).join(" ");
    }
    const totalMinutes = (ms + 30000n) / 60000n;
    const hours = t("{n} 小时", { n: (totalMinutes / 60n).toLocaleString(locale) });
    const minutes = Number(totalMinutes % 60n);
    return (ms % 60000n ? "≈ " : "") + hours + (minutes ? " " + t("{n} 分钟", { n: minutes }) : "");
  };
}

export function UtilizationTimes({ data }: { data: Pick<AssetUtilization, "quantityMillis" | "unit"> & { coveredMillis?: number } }) {
  const { t, locale } = useLocale(), duration = useUtilizationDuration();
  const exact = (value: Duration) => millis(value)?.toLocaleString(locale) ?? t("待核实");
  return <>
    <RecordFacts items={measures.map(({ key, label }) => ({ key, label: t(label), value: duration(data.quantityMillis[key]) }))} />
    <RecordDisclosure title={t("核对毫秒原值")}>
      <RecordFacts items={[
        ...(data.coveredMillis === undefined ? [] : [{ key: "covered", label: t("历史覆盖时长") + " · ms", value: exact(data.coveredMillis) }]),
        ...measures.map(({ key }) => ({ key, label: t(labels[key]) + " · " + data.unit + " × ms", value: exact(data.quantityMillis[key]) }))
      ]} />
    </RecordDisclosure>
  </>;
}

/** 经营比率只展示服务端已核定的值。原始比值单列，不能据局部区间补算。 */
export function utilizationRate(row: Pick<AssetUtilization, "status" | "utilizationPercent" | "quantityMillis">) {
  const rate = row.utilizationPercent;
  return row.status === "complete" && /^[1-9]\d*$/.test(row.quantityMillis.registered)
    && rate != null && Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate + "%" : undefined;
}
type Subject = { timeZone: string; locationId: string } & (
  { kind: "asset"; id: string } | { kind: "lot"; id: string; itemGroupId: string } | { kind: "stock"; itemGroupId: string }
);
type Range = { startAt: string; endAt: string };

export function canReadUtilization(host: ReturnType<typeof useCorePageHost>) {
  return host.canAccess("rental", [{ resource: "asset.profit", action: "view" }, { resource: "order", action: "view" }])
    && (host.canAccess("rental", [{ resource: "asset", action: "view" }])
      || host.canAccess("rental", [{ resource: "asset", action: "manage" }]));
}

function initialRange(timeZone: string, effectiveTo?: string | null): Range {
  const end = effectiveTo ? Math.min(Date.now(), Date.parse(effectiveTo)) : Date.now();
  const month = businessDateKey(new Date(end - 1).toISOString(), timeZone).slice(0, 7);
  const start = businessInstantAt(month + "-01", 0, timeZone);
  return { startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString() };
}

/** 数量库存未建批次时，也可按型号与地点核对历史。当前结余不参与期间计算。 */
export function StockUtilizationDrawer({ context, stock, close }: {
  context: RentalCatalogPageContext; stock: RentalStockBalance; close(): void;
}) {
  const { t } = useLocale(), host = useCorePageHost();
  const current = () => !!context.scopeKey && context.currentScopeKey() === context.scopeKey && canReadUtilization(host);
  const calendar = useQuery({
    queryKey: ["rental-core", "stock-utilization-calendar", context.scopeKey],
    enabled: current(), retry: false, gcTime: 0, refetchOnWindowFocus: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const { calendar: { timeZone } } = await context.api.businessSettings({ signal });
      if (signal.aborted || !current() || !timeZone || !isValidTimeZone(timeZone)) throw new Error(t("经营范围已变化"));
      return { timeZone, range: initialRange(timeZone) };
    },
  });
  const period = calendar.isSuccess && !calendar.isPlaceholderData && calendar.fetchStatus === "idle" ? calendar.data : undefined;
  if (!current()) return null;
  return <Drawer open destroyOnHidden size={860} onClose={close} title={t("历史利用率")}
    headerDescription={[stock.itemGroupName || stock.itemGroupId, stock.locationName || stock.locationId].join(" · ")}>
    <QueryState loading={calendar.isPending || calendar.isFetching} error={calendar.error} onRetry={() => calendar.refetch({ throwOnError: true })}>
      {period && <UtilizationPanel context={context} initial={period.range} subject={{ kind: "stock", itemGroupId: stock.itemGroupId,
        locationId: stock.locationId, timeZone: period.timeZone }} />}
    </QueryState>
  </Drawer>;
}

// 原档案与批次可单独查经营时间。这里不读取财务期间，避免要求额外的成本、收支和退出权限。
export function UtilizationSection({ context, subject, effectiveTo }: {
  context: RentalCatalogPageContext; subject: Subject; effectiveTo?: string | null;
}) {
  const { t } = useLocale(), host = useCorePageHost();
  const [range, setRange] = useState<Range>();
  if (!canReadUtilization(host)) return null;
  const toggle = () => {
    setRange(range ? undefined : initialRange(subject.timeZone, effectiveTo));
  };
  return <ListSection title={t("历史利用率")} extra={<Button aria-expanded={!!range} onClick={toggle}>{t(range ? "收起" : "查看详情")}</Button>}>
    {range && <UtilizationPanel context={context} subject={subject} initial={range} />}
  </ListSection>;
}

export function UtilizationPanel({ context, subject, initial }: {
  context: RentalCatalogPageContext; subject: Subject; initial: Range;
}) {
  const { t } = useLocale();
  const [mode, setMode] = useState("object");
  const [range, setRange] = useState(initial);
  const { timeZone, locationId } = subject;
  const params: AssetUtilizationQuery = subject.kind === "asset"
    ? { kind: "asset", assetId: subject.id, ...(mode === "location" && { locationId }), ...range }
    : subject.kind === "stock" || mode === "stock" ? { kind: "stock", itemGroupId: subject.itemGroupId, locationId, ...range }
    : { kind: "lot", lotId: subject.id, ...range };
  const start = businessDateBinding(timeZone, range.startAt), end = businessDateBinding(timeZone, range.endAt);
  return <RecordDetailStack>
    {subject.kind !== "stock" && <Segmented value={mode} onChange={value => setMode(String(value))} options={[
      { value: "object", label: t(subject.kind === "asset" ? "单件资产" : "经营批次") },
      ...(subject.kind === "asset" ? [{ value: "location", label: t("仅本地点") }] : [{ value: "stock", label: t("同地点商品库存池") }])
    ]} />}
    <DatePicker.RangePicker showTime needConfirm showNow={false} allowClear={false} style={{ maxWidth: "100%" }}
      value={[start.getValueProps(range.startAt).value, end.getValueProps(range.endAt).value]}
      onChange={dates => {
        const startAt = start.getValueFromEvent(dates?.[0]), endAt = end.getValueFromEvent(dates?.[1]);
        if (startAt && endAt) setRange({ startAt, endAt });
      }} />
    <p>{t("选择区间时区")} · {timeZone} · {t("含起不含止")}{params.kind === "stock" && " · " + params.itemGroupId}
      {(mode === "location" || params.kind === "stock") && " · " + locationId}</p>
    <UtilizationInterval context={context} params={params} timeZone={timeZone} />
  </RecordDetailStack>;
}

export function sameUtilizationTarget(target: AssetUtilization["target"], expected: AssetUtilization["target"]) {
  if (target.kind === "stock") return expected.kind === "stock" && target.itemGroupId === expected.itemGroupId && target.locationId === expected.locationId;
  if (target.kind === "lot") return expected.kind === "lot" && target.lotId === expected.lotId;
  return expected.kind === "asset" && target.assetId === expected.assetId && target.locationId === expected.locationId;
}

/** 原档案和库存使用独立区间查询。月报只把已核对过版本的明细交给下方展示组件。 */
function UtilizationInterval({ context, params, timeZone }: {
  context: RentalCatalogPageContext; params: AssetUtilizationQuery; timeZone: string;
}) {
  const { t } = useLocale(), host = useCorePageHost();
  const canRead = () => !!context.scopeKey && context.currentScopeKey() === context.scopeKey
    && canReadUtilization(host);
  const valid = businessInstantValid(params.startAt) && businessInstantValid(params.endAt)
    && Date.parse(params.startAt) < Date.parse(params.endAt) && Date.parse(params.endAt) <= Date.now();
  const query = useQuery({ queryKey: ["rental-core", "utilization", context.scopeKey, params, timeZone], enabled: valid && canRead(),
    retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!canRead()) throw new Error(t("经营读取受限"));
      const result = await context.api.assetUtilization(params, { signal });
      if (!sameUtilizationTarget(result.target, params) || signal.aborted || result.timeZone !== timeZone || !canRead()
        || Date.parse(result.window.startAt) !== Date.parse(params.startAt) || Date.parse(result.window.endAt) !== Date.parse(params.endAt))
        throw new Error(t("经营范围已变化"));
      return result;
    } });
  if (!canRead()) return <Alert type="warning" title={t("经营读取受限")} />;
  if (!valid) return <Alert type="warning" title={t("请选择已发生的时段")} />;
  return <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
    {query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" &&
      <UtilizationDetails data={query.data} canRead={canRead} />}
  </QueryState>;
}

export function UtilizationDetails({ data, canRead, report = false }: {
  data: AssetUtilizationView; canRead(): boolean; report?: boolean;
}) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { compact, toggle } = useCompactList(), duration = useUtilizationDuration();
  const { target, timeZone, unit } = data;
  if (!canRead()) return <Alert type="warning" title={t("经营读取受限")} />;
  // 只有单件的工单和管控明确提供原对象号。在途还可能是交接事件，不能当成调拨单号。
  const sourceLink = (row: AssetTimeFact) => {
    if (target.kind !== "asset" || (row.kind !== "maintenance" && row.kind !== "control")) return row.sourceId;
    const page = row.kind === "maintenance" ? rentalWorkOrderLocation(row.sourceId)
      : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id };
    const definition = host.pages.get(corePageKey(page.coreId, page.pageId))?.definition;
    if (!definition || !host.canAccess(page.coreId, definition.permissions)) return row.sourceId;
    return <>{compact && <div>{row.sourceId}</div>}<Button type="link" onClick={() => {
      if (!canRead() || !host.canAccess(page.coreId, definition.permissions) || !data.sources.includes(row)) return;
      const filter = row.kind === "control" ? "?" + new URLSearchParams({ assetId: target.assetId, controlId: row.sourceId }) : "";
      host.navigate(resolveCorePageLocation(host.pages, page) + filter);
    }}>{compact ? t("查看详情") : row.sourceId}</Button></>;
  };
  const formatter = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (time: string) => formatter.format(new Date(time));
  const span = (row: Range) => <>{at(row.startAt)}<br />{at(row.endAt)}</>;
  const period = (row: Range) => ({ key: "period", label: t("含起不含止"), value: span(row), wide: true });
  const reasons = (row: AssetUtilization["slices"][number]) => row.issues.map(key => t(issues[key])).join(locale === "en-US" ? ", " : "、") || "—";
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "status", label: t("历史覆盖"), value: t(states[data.status]) },
      { key: "covered", label: t("历史覆盖时长"), value: duration(data.coveredMillis) },
      { key: "utilization", label: t("在册利用率"), value: utilizationRate(data) ?? t(data.status === "not_applicable" ? "不适用" : "待核实") },
      { key: "raw", label: t("原始比值"), value: data.rawPercent == null ? "—" : data.rawPercent + "%" },
      period(data.window), { key: "zone", label: t("时区"), value: timeZone }, { key: "asOf", label: t("截至时点"), value: at(data.window.asOf) }
    ]} />
    {target.kind === "lot" && data.gaps.some(gap => gap.reason === "lot_untraced") &&
      <Alert type="warning" title={t("本批次有待核份额")} description={t(report
        ? "本批次仅列已核实的出租数量时间。其余份额待核，可按原型号和地点查询数量池。"
        : "实际出租只列已归集且核实交接的数量时间。其余份额的占用与闲置情况待核，可切换到同地点商品库存池查看整体情况。")} />}
    <ListSection title={t("数量时长 · 按{unit}累计", { unit })}>
      <p className="muted">{t("每件分别累计时长。历史覆盖只计有据的时段，缺失时段的闲置情况待核。")}</p>
      <UtilizationTimes data={data} />
    </ListSection>
    {toggle}
    {data.gaps.length > 0 && <ListSection title={t("待核缺口")}>
      <Table dataSource={data.gaps} rowKey={row => JSON.stringify(row)} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
        compactRow={compact ? row => <RecordFacts items={[period(row), { key: "reason", label: t("原因"), value: t(issues[row.reason]) },
          { key: "source", label: t("来源"), value: row.sourceId ?? "—" }]} /> : undefined} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("原因"), render: (_, row) => t(issues[row.reason]) },
          { title: t("来源"), render: (_, row) => row.sourceId ?? "—" }
        ]} />
    </ListSection>}
    <ListSection title={t("经营区间") + " · " + unit}>
      <Table dataSource={data.slices} rowKey="startAt" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[period(row),
          ...ASSET_TIME_KINDS.map(key => ({ key, label: t(labels[key]), value: row.quantities[key] })),
          { key: "idle", label: t("可证闲置"), value: row.idle ?? t("待核实") },
          { key: "overlap", label: t("区间重叠"), value: t(row.overlap ? "是" : "否") },
          { key: "reason", label: t("原因"), value: reasons(row), wide: true }]} /> : undefined} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("区间重叠"), render: (_, row) => t(row.overlap ? "是" : "否") },
          ...ASSET_TIME_KINDS.map(kind => ({ title: t(labels[kind]), dataIndex: ["quantities", kind] })),
          { title: t("可证闲置"), render: (_, row) => row.idle ?? t("待核实") }, { title: t("原因"), render: (_, row) => reasons(row) }
        ]} />
    </ListSection>
    <ListSection title={t("原始来源")}>
      <Table dataSource={data.sources} rowKey={row => JSON.stringify(row)} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[period(row), { key: "kind", label: t("类型"), value: t(labels[row.kind]) },
          { key: "quantity", label: t("数量"), value: row.quantity + " " + unit }, { key: "place", label: t("地点"), value: row.locationId ?? "—" },
          { key: "source", label: t("来源"), value: sourceLink(row), wide: true }]} /> : undefined} columns={[
          { title: t("期间"), render: (_, row) => span(row) }, { title: t("类型"), render: (_, row) => t(labels[row.kind]) },
          { title: t("数量") + " · " + unit, dataIndex: "quantity" }, { title: t("地点"), render: (_, row) => row.locationId ?? "—" },
          { title: t("来源"), render: (_, row) => sourceLink(row) }
        ]} />
    </ListSection>
  </RecordDetailStack>;
}
