/** 目录、全筛选汇总与经营月使用各自的受权读口。钻取原对象后保留汇总口径、筛选与页码。 */
import { useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import dayjs from "dayjs";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, ContentTransition, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, RecordDetailStack,
  RecordFacts, Segmented, Select, Table, Tabs } from "@rental-os/platform-admin/ui";
import { ASSET_PERIOD_ACTIONS, assetPeriodTarget, periodMonth, type AssetPeriodAction, type AssetPeriodCommand,
  type AssetPeriodReceipt, type AssetPeriodTarget, type AssetPeriodView, type AssetReportRow } from "@rental-os/rental-core";
import { businessDateKey, isValidTimeZone } from "@rental-os/rental-core/business-day";
import { useAssetOperation } from "./useAssetOperation";
import { assetPeriodLocation, assetPeriodTab, rentalAssetLocation, RENTAL_CATALOG_PAGES } from "./pages";
import type { RentalCatalogPageContext } from "./page-context";
import { AssetPeriodEditor, periodActions, type PeriodEdit } from "./AssetPeriodEditor";
import { AssetPeriodLedger } from "./AssetPeriodLedger";
import { PERIOD_LEDGER_FILTER_KEYS, periodDownload, periodLedgerSelection } from "./asset-period-selection";
import { AssetAccountingReport } from "./AssetAccountingReport";
import { AssetTimeReportPanel } from "./AssetTimeReport";
import { canReadUtilization } from "./UtilizationPanel";
import { lotHandoverGaps } from "./asset-accounting-messages";
import { downloadAccounting } from "./accounting-export";

type PeriodRef = { target: AssetPeriodTarget; month: string; action: AssetPeriodAction; operationId: string };
function parsePeriod(value: unknown) {
  const ref = value as PeriodRef | undefined;
  return ref && Object.keys(ref).length === 4 && assetPeriodTarget.safeParse(ref.target).success && periodMonth.safeParse(ref.month).success
    && ASSET_PERIOD_ACTIONS.includes(ref.action) && typeof ref.operationId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(ref.operationId) ? ref : null;
}
const same = (a: AssetPeriodTarget, b: AssetPeriodTarget) => a.kind === b.kind && a.id === b.id;

export function AssetAccountingPage(context: RentalCatalogPageContext) {
  const { kind, targetId } = useParams();
  const [params, setParams] = useSearchParams();
  const { t } = useLocale(), host = useCorePageHost();
  const target = assetPeriodTarget.safeParse({ kind, id: targetId }).data;
  const requested = params.getAll("month");
  const selected = requested.length === 1 ? periodMonth.safeParse(requested[0]).data : undefined;
  // 直接进经营台时按当前空间的营业日历选月，浏览器可能处于另一个月份。
  // 仅有批次核算权时允许显式选月，不要求用户额外取得营业设置权限。
  const needsCalendar = !requested.length || (!target && params.get("view") === "utilization" && canReadUtilization(host));
  const canReadCalendar = needsCalendar && !!context.scopeKey && context.currentScopeKey() === context.scopeKey
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.accounting.permissions)
    && host.canAccess("rental", [{ resource: "order", action: "view" }]);
  const calendarZone = useQuery({
    queryKey: ["rental-core", "accounting-zone", context.scopeKey], enabled: canReadCalendar,
    gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      const { calendar } = await context.api.businessSettings({ signal });
      if (signal.aborted || !calendar.timeZone || !isValidTimeZone(calendar.timeZone)) return null;
      return calendar.timeZone;
    }
  });
  const timeZone = canReadCalendar && calendarZone.isSuccess && !calendarZone.isPlaceholderData ? calendarZone.data : undefined;
  const month = selected ?? (!requested.length && timeZone ? businessDateKey(new Date().toISOString(), timeZone).slice(0, 7) : undefined);
  if ((kind || targetId) && !target) return <CorePage title={t("资产经营")}><Alert type="warning" title={t("经营对象无效")} /></CorePage>;
  const change = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    // 原订单或处置款只随首次钻取定位，换月、切换口径及更改核算项后查看对应的完整明细。
    next.delete("fromOrder");
    next.delete("fromExit");
    next.delete("entry");
    next.delete("serviceMonth");
    // 同月同口径内查看金额明细仍绑定汇总选中的关期版本，不能随核算项切换读到新调整。
    const changedMonth = Object.hasOwn(patch, "month") && patch.month !== month;
    const changedBasis = Object.hasOwn(patch, "tab") && patch.tab !== params.get("tab");
    if (changedMonth) for (const key of PERIOD_LEDGER_FILTER_KEYS) next.delete(key);
    if (!target || changedMonth || changedBasis) {
      next.delete("reportVersion");
      next.delete("reportAt");
    }
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  if (!month) return <CorePage title={t("资产经营")}>
    <QueryState loading={canReadCalendar && calendarZone.isFetching}>
      <ListFilterBar><ListFilterItem label={t("经营月份")} width="date">
        <DatePicker picker="month" placeholder={t("请选择经营月份")} allowClear={false}
          onChange={date => { if (date) change({ month: date.format("YYYY-MM") }); }} />
      </ListFilterItem></ListFilterBar>
    </QueryState>
  </CorePage>;
  return <Accounting key={JSON.stringify([context.scopeKey, target, month])} context={context} month={month} timeZone={timeZone ?? undefined}
    target={target} params={params} change={change} />;
}

type Props = { context: RentalCatalogPageContext; month: string; timeZone?: string; target?: AssetPeriodTarget; params: URLSearchParams;
  change(patch: Record<string, string | undefined>): void };
function Accounting({ context, target, month, timeZone, params, change }: Props) {
  const host = useCorePageHost(), { t, locale } = useLocale();
  const { api, scopeKey } = context;
  const [editing, setEditing] = useState<PeriodEdit>();
  const submitted = useRef<string | undefined>(undefined);
  const [denied, setDenied] = useState(false);
  const [receipt, setReceipt] = useState<Exclude<AssetPeriodReceipt, { status: "unknown" }>>();
  const mayRead = () => !!scopeKey && context.currentScopeKey() === scopeKey && host.canAccess("rental", RENTAL_CATALOG_PAGES.accounting.permissions);
  const original = useAssetOperation<PeriodRef, AssetPeriodReceipt>(context, {
    name: "asset-period", parse: parsePeriod, current: mayRead,
    onDenied: () => { setDenied(true); setEditing(undefined); setReceipt(undefined); },
    original: ref => api.assetPeriodReceipt(ref.target, ref.action, ref.operationId),
    matches: (ref, result) => same(result.target, ref.target) && result.action === ref.action &&
      (result.status === "committed" ? !!result.eventId && Number.isSafeInteger(result.revision) && result.revision > 0 : result.status === "rejected" && !!result.message)
  });
  const query = useQuery({ queryKey: ["rental-core", "asset-period", scopeKey, target, month], enabled: !!target && mayRead(),
    retry: false, refetchOnMount: "always", refetchOnWindowFocus: !editing, refetchOnReconnect: !editing,
    gcTime: 0, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      if (!target) throw new Error(t("经营对象无效"));
      const result = await api.assetPeriod(target, month, { signal });
      if (!same(result.target, target) || result.month !== month || !mayRead() || signal.aborted
        || !result.timeZone || !isValidTimeZone(result.timeZone) || !result.previewToken || !(Date.parse(result.startAt) < Date.parse(result.endAt)))
        throw new Error(t("经营范围已变化"));
      return result;
    } });
  const result = !denied && mayRead() && query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const fromReport = params.has("reportVersion") || params.has("reportAt");
  const reportTab = params.get("tab");
  const reportVersion = params.get("reportVersion"), reportAt = params.get("reportAt");
  const snapshot = reportTab === "adjusted" ? result?.adjusted ?? result?.closed : result?.closed;
  // 关期和调整版只能复读汇总当时选中的原版本。最新政策或新调整不能悄悄替换原金额。
  const matchesReport = !fromReport || params.getAll("reportVersion").length === 1 && params.getAll("reportAt").length === 1
    && (reportTab === "closed" || reportTab === "adjusted") && !!reportAt && Number.isFinite(Date.parse(reportAt))
    && (reportVersion === "unclosed" ? !snapshot : !!snapshot && String(snapshot.version) === reportVersion
      && Date.parse(snapshot.observedAt) === Date.parse(reportAt));
  const view = matchesReport ? result : undefined;
  const selection = view && periodLedgerSelection(view, params);
  const selected = view && selection && view.canExport ? periodDownload(view, selection) : null;
  const live = useRef({ view, editing, params });
  live.current = { view, editing, params };
  const check = (expected: AssetPeriodView | undefined) => {
    original.check();
    if (!expected || expected !== live.current.view) throw new Error(t("期间预览已变化，请重新核对"));
  };
  const pending = original.pending;
  const disabled = original.blocked || !!pending || original.busy;
  const tracingLot = view?.target.kind === "lot" && view.current.gaps.some(code => Object.hasOwn(lotHandoverGaps, code));
  const can = (action: AssetPeriodAction) => !!view && !tracingLot && view.allowedActions.includes(action);
  const editorOpen = editing && view && editing.view.previewToken === view.previewToken && can(editing.action);
  const report = params.get("view") === "report";
  const utilization = params.get("view") === "utilization";
  const tab = utilization ? "utilization" : report ? "report" : "directory";
  const canReadTime = canReadUtilization(host);
  const navigate = (subject?: AssetPeriodTarget, selectedMonth = month, tab?: string, metric?: string,
    snapshot?: Pick<AssetReportRow, "version" | "observedAt">) => {
    original.check();
    const next = new URLSearchParams(params);
    next.delete("fromOrder");
    next.delete("fromExit");
    next.delete("entry");
    next.delete("serviceMonth");
    next.delete("reportVersion");
    next.delete("reportAt");
    next.set("month", selectedMonth);
    if (!subject || !target || !same(subject, target) || selectedMonth !== month)
      for (const key of PERIOD_LEDGER_FILTER_KEYS) next.delete(key);
    if (tab) next.set("tab", tab);
    else next.delete("tab");
    if (metric) next.set("metric", metric);
    else next.delete("metric");
    if (subject && snapshot && (tab === "closed" || tab === "adjusted")) {
      next.set("reportVersion", snapshot.version === null ? "unclosed" : String(snapshot.version));
      next.set("reportAt", snapshot.observedAt);
    }
    if (subject && !report) next.set("type", subject.kind);
    const page = subject ? assetPeriodLocation(subject.kind, subject.id) : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.accounting.id };
    host.navigate(resolveCorePageLocation(host.pages, page) + "?" + next.toString());
  };
  const refresh = async () => {
    original.check();
    if (target) await query.refetch({ throwOnError: true });
    original.check();
    setDenied(false);
  };
  const complete = async (result: Exclude<AssetPeriodReceipt, { status: "unknown" }>) => {
    original.check();
    setReceipt(result);
    if (result.status === "rejected") throw new Error(t(result.message));
    setEditing(undefined);
    if (target && same(target, result.target)) void query.refetch();
  };
  const recover = async () => complete(await original.run());
  const submit = async (command: AssetPeriodCommand) => {
    if (!target || !editing || !view || !can(command.action)) throw new Error(t("期间预览已变化，请重新核对"));
    const ref = { target, month, action: command.action, operationId: command.operationId };
    setReceipt(undefined);
    const response = await original.run({ ref, assertWrite: () => {
      check(editing.view);
      if (live.current.editing !== editing || command.action !== editing.action || command.previewToken !== editing.view.previewToken || command.month !== month)
        throw new Error(t("期间预览已变化，请重新核对"));
      submitted.current = command.operationId;
    }, send: () => api.assetPeriodCommand(target, command) });
    await complete(response);
  };
  const canExport = () => !!selected && live.current.params === params && view?.canExport
    && host.canAccess("rental", [{ resource: "asset.profit", action: "export" }]);
  const download = async () => {
    check(view);
    if (!view || !selected || !canExport()) throw new Error(t("经营导出受限"));
    const data = await original.protect(() => api.exportAssetPeriod(view.target, month, view.previewToken));
    check(view);
    if (!canExport() || !data.canExport || !same(view.target, data.target) || data.month !== month || data.previewToken !== view.previewToken
      || data.revision !== view.revision || data.timeZone !== view.timeZone || data.startAt !== view.startAt || data.endAt !== view.endAt || data.currency !== view.currency
      || data.closed?.version !== view.closed?.version || data.closed?.observedAt !== view.closed?.observedAt
      || data.adjusted?.version !== view.adjusted?.version || data.adjusted?.observedAt !== view.adjusted?.observedAt)
      throw new Error(t("期间预览已变化，请重新核对"));
    // 重新授权的读口会返回新的查询时刻。保留预览时点，其余原件及筛选结果须逐项相同。
    const verified = { ...data, observedAt: view.observedAt, current: { ...data.current, observedAt: view.current.observedAt } };
    const file = periodDownload(verified, periodLedgerSelection(verified, params));
    if (!file || JSON.stringify(file) !== JSON.stringify(selected)) throw new Error(t("期间预览已变化，请重新核对"));
    downloadAccounting(file);
  };
  const back = target?.kind === "asset" ? rentalAssetLocation(target.id) : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: target?.id ?? "" } };
  const backPermissions = target?.kind === "asset" ? RENTAL_CATALOG_PAGES.assetDetail.permissions : RENTAL_CATALOG_PAGES.operatingLotDetail.permissions;
  const at = (date: string | null) => date && view ? new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(date)) : "—";
  if (!mayRead() || denied) return <CorePage title={t("资产经营")}><Alert type="warning" title={t("经营读取受限")}
    action={mayRead() && <ActionButton label={t("刷新")} onAction={refresh} />} /></CorePage>;
  // 其他标签的待核记录只在页内按原键核对，不能据此关闭当前抽屉的草稿。
  const recoverInEditor = editorOpen && pending && submitted.current === pending.operationId;
  const recovery = pending && <Alert type="warning" title={t("办理结果待核，请查询原操作")}
    description={[t(periodActions[pending.action]), pending.target.id, pending.month, pending.operationId].join(" · ")}
    action={<ActionButton label={t("核对原操作")} disabled={original.blocked || !!editorOpen && !recoverInEditor} pending={original.busy} onAction={recover} />} />;
  return <CorePage title={t(target ? "经营核对" : "资产经营")} summary={view?.label} actions={target ? [
    { id: "list", label: { default: t("返回经营台") }, kind: "open", slot: "navigation", open: () => navigate() },
    { id: "source", label: { default: t(target.kind === "lot" ? "经营批次详情" : "经营档案") }, kind: "open", permissions: backPermissions, open: () => {
      original.check();
      const search = new URLSearchParams({ month, ...(target.kind === "asset" && { tab: "operating" }) });
      const tab = assetPeriodTab(params);
      if (tab) search.set("accountingTab", tab);
      if (host.canAccess("rental", backPermissions)) host.navigate(resolveCorePageLocation(host.pages, back) + "?"
        + search);
    } },
    { id: "refresh", label: { default: t("刷新") }, kind: "command", slot: "tools", pending: query.isFetching, disabled: !!editing, execute: refresh },
    ...(canExport() ? [{ id: "export", label: { default: t(selected === view ? "导出整月经营核对" : "导出当前明细") },
      kind: "command" as const, execute: download, disabled: !!editing }] : [])
  ] : [{ id: "compositions", label: { default: t("固定组合") }, kind: "navigate",
    permissions: RENTAL_CATALOG_PAGES.fixedCompositions.permissions, to: { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.fixedCompositions.id } }]}>
    <RecordDetailStack>
      {original.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {!recoverInEditor && recovery}
      {receipt && <Alert type={receipt.status === "committed" ? "success" : "error"}
        title={receipt.status === "committed" ? t("已核实原操作") : t(receipt.message)}
        description={[receipt.target.id, t(periodActions[receipt.action]), receipt.operationId, ...(receipt.status === "committed" ? [receipt.eventId] : [])].join(" · ")} />}
      {!target && <Tabs activeKey={tab} onChange={view => change({ view })}
        items={[{ key: "directory", label: t("经营对象目录") }, { key: "report", label: t("期间汇总") },
          ...(canReadTime ? [{ key: "utilization", label: t("历史利用率") }] : [])]} />}
      <ContentTransition value={target ? "period" : tab}>
        <RecordDetailStack>
          {(target || tab === "directory") && <ListFilterBar><ListFilterItem label={t("经营月份")} width="date">
            <DatePicker picker="month" disabled={!!editing || original.busy} value={dayjs(month)} allowClear={false}
              onChange={date => { if (date) change({ month: date.format("YYYY-MM") }); }} />
          </ListFilterItem></ListFilterBar>}
          {!target && tab === "directory" && <Directory context={context} params={params} change={change} navigate={navigate} />}
          {!target && report && <AssetAccountingReport context={context} month={month} params={params} change={change}
            navigate={navigate} check={original.check} protect={original.protect} />}
          {!target && utilization && (canReadTime
            ? <AssetTimeReportPanel context={context} month={month} timeZone={timeZone} params={params} change={change}
                check={original.check} protect={original.protect} />
            : <Alert type="warning" title={t("经营读取受限")} />)}
        </RecordDetailStack>
      </ContentTransition>
      {target &&
        <QueryState loading={query.isFetching || query.isPending} error={query.error} onRetry={refresh}>
          {result && !matchesReport && <Alert type="warning" title={t("汇总中的期间版本已变化，请返回期间汇总重新核对")}
            action={<Button onClick={() => navigate()}>{t("返回期间汇总")}</Button>} />}
          {view && selection && <RecordDetailStack>
            <RecordFacts items={[
              { key: "id", label: t(target.kind === "asset" ? "资产编号" : "经营批次"), value: view.target.id },
              { key: "place", label: t("地点"), value: view.locationId }, { key: "product", label: t("商品"), value: view.itemGroupId },
              { key: "count", label: t("登记数量"), value: view.quantity + " " + view.unit }, { key: "currency", label: t("币种"), value: view.currency },
              { key: "window", label: t("经营期间"), value: at(view.startAt) + " — " + at(view.endAt) },
              { key: "at", label: t("截至时点"), value: at(view.observedAt) }, { key: "zone", label: t("时区"), value: view.timeZone },
              { key: "activated", label: t("启用时间"), value: at(view.activatedAt) }, { key: "exited", label: t("退出时间"), value: at(view.exitedAt) }
            ]} />
            <AssetPeriodLedger context={context} view={view} selection={selection} change={change}
              selectTab={(tab, selected = month, metric) => change({ tab, month: selected, metric })}
              can={can} disabled={disabled} check={() => check(view)} open={edit => {
              check(edit.view);
              if (can(edit.action) && !disabled) setEditing(edit);
            }} />
          </RecordDetailStack>}
        </QueryState>}
      {editing && view && (!editorOpen
        ? <Alert type="warning" title={t("期间预览已变化，请重新核对")} action={<Button onClick={() => setEditing(undefined)}>{t("放弃本次编辑")}</Button>} />
        : <AssetPeriodEditor edit={editing} disabled={disabled || editing.view !== view} submit={submit}
            recovery={recoverInEditor && recovery} onClose={() => setEditing(undefined)} />)}
    </RecordDetailStack>
  </CorePage>;
}

function Directory({ context, params, change, navigate }: Pick<Props, "context" | "params" | "change"> & { navigate(target: AssetPeriodTarget): void }) {
  const host = useCorePageHost(), { t } = useLocale();
  const { api, scopeKey } = context;
  const assets = host.canAccess("rental", RENTAL_CATALOG_PAGES.assets.permissions);
  const lots = host.canAccess("rental", RENTAL_CATALOG_PAGES.operatingLots.permissions);
  const kind = lots && (params.get("type") === "lot" || !assets) ? "lot" : "asset";
  const after = kind === "lot" ? params.get("after") ?? undefined : undefined;
  const query = useQuery({ queryKey: ["rental-core", "period-directory", scopeKey, kind, after], retry: false, enabled: assets || lots,
    refetchInterval: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      if (kind === "asset") {
        const rows = await api.assets({ signal });
        return { rows: rows.map(row => ({ id: row.id, name: row.assetNo, locationId: row.locationId, location: row.locationName, product: row.itemGroupName, quantity: row.serialNo })), next: null };
      }
      const page = await api.operatingLots({ after }, { signal });
      return { rows: page.rows.map(row => ({ id: row.id, name: row.label, locationId: row.locationId, location: row.locationId, product: row.itemGroupId, quantity: row.quantity + " " + row.unit })), next: page.nextAfter };
    } });
  if (!assets && !lots) return <Alert type="warning" title={t("经营对象目录读取受限")} />;
  const data = query.isSuccess && !query.isPlaceholderData && query.fetchStatus === "idle" ? query.data : undefined;
  const keyword = params.get("q") ?? "", location = params.get("place");
  const locations = [...new Map(data?.rows.map(row => [row.locationId, row.location]))].map(([value, name]) => ({ value, name }));
  // 旧单件目录链接按名称筛选，只在当前目录能够唯一对应地点时兼容。
  const namedLocations = locations.filter(row => row.name === location);
  const selectedLocation = locations.find(row => row.value === location) ?? (namedLocations.length === 1 ? namedLocations[0] : undefined);
  const locationId = kind === "lot" ? location : selectedLocation?.value;
  const invalidLocation = !!data && kind === "asset" && !!location && !locationId;
  const rows = data?.rows.filter(row => (!location || locationId === row.locationId) && [row.id, row.name, row.product, row.quantity].some(value => value?.toLowerCase().includes(keyword.trim().toLowerCase())));
  const requestedPage = Number(params.get("directoryPage") ?? 1);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0
    ? Math.min(requestedPage, Math.max(1, Math.ceil((rows?.length ?? 0) / 20))) : 1;
  return <RecordDetailStack>
    <ListFilterBar>
      {assets && lots && <Segmented value={kind} onChange={value => change({ type: String(value), after: undefined, q: undefined, place: undefined, directoryPage: undefined })}
        options={[{ value: "asset", label: t("单件资产") }, { value: "lot", label: t("经营批次") }]} />}
      <ListFilterItem width="search"><Input aria-label={t("查找经营对象")} placeholder={t(kind === "lot" ? "在本页查找批次或商品" : "查找资产、商品或序列号")}
        allowClear value={keyword} onChange={event => change({ q: event.target.value, directoryPage: undefined })} /></ListFilterItem>
      <ListFilterItem><Select allowClear aria-label={t("地点")} placeholder={t("全部地点")} value={locationId ?? location ?? undefined}
        options={locations.map(({ value, name }) => ({ value, label: name === value ? name : name + " · " + value }))}
        onChange={place => change({ place, directoryPage: undefined })} /></ListFilterItem>
    </ListFilterBar>
    {invalidLocation && <Alert type="warning" title={t("原地点筛选无法唯一定位，请重新选择地点。")} />}
    <QueryState loading={query.isPending} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      <Table dataSource={rows} rowKey="id" loading={query.isFetching} onRefresh={() => query.refetch({ throwOnError: true })}
        scroll={{ x: "max-content" }} pagination={kind === "lot" ? false : { current: page, pageSize: 20, showSizeChanger: false,
          onChange: page => change({ directoryPage: page > 1 ? String(page) : undefined }) }} columns={[
          { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.name} secondary={row.id} /> },
          { title: t("商品"), dataIndex: "product" }, { title: t("地点"), render: (_, row) => <DataTableText
            primary={row.location} secondary={row.location !== row.locationId ? row.locationId : undefined} /> },
          { title: t(kind === "lot" ? "登记数量" : "序列号"), dataIndex: "quantity" },
          { title: t("操作"), render: (_, row) => <Button onClick={() => navigate({ kind, id: row.id })}>{t("经营核对")}</Button> }
        ]} />
      {kind === "lot" && <>
        <Button disabled={!after} onClick={() => change({ after: undefined })}>{t("首页")}</Button>
        <Button disabled={!data?.next} onClick={() => change({ after: data?.next ?? undefined })}>{t("下一页")}</Button>
      </>}
    </QueryState>
  </RecordDetailStack>;
}
