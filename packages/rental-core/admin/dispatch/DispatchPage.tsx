/** 配送和回收调度只组织原履约。角色、地点和路由改变时卸载上一份清单和编辑器。 */
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { CorePage } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, Input, ListFilterBar, ListFilterItem, RecordDetailStack, Select, Tabs } from "@rental-os/platform-admin/ui";
import { ACQUISITION_COST_VIEW, assetProfileId, dispatchRouteKey, type DispatchResource, type DispatchResourceVersion } from "@rental-os/rental-core";
import { isValidTimeZone } from "@rental-os/rental-core/business-day";
import { rentalOrderSessionIdentity, rentalRecordRead, useRentalOrderContext } from "../orders/page-context";
import { DispatchResources, ResourceEditor } from "./DispatchResources";
import { DispatchRouteDetails, DispatchRoutes, RouteClosure, type RouteEdit } from "./DispatchRoutes";
import { DispatchSources, type LocalSource } from "./DispatchSources";
import { DispatchPlanner } from "./DispatchPlanner";
import { DispatchReliefCancellation, DispatchReliefPlanner } from "./DispatchRelief";
import { DispatchConnections } from "./DispatchConnections";
import { DispatchCosts } from "./DispatchCosts";
import { useDispatchCostText } from "./cost-messages";
import { readDispatchCostReference } from "./useDispatchCosts";
import { actionLabels, resourceLabels } from "./messages";
import { type DispatchWork, type VerifiedDispatch, useDispatch } from "./useDispatch";

type Edit = RouteEdit | { action: "new"; initial: LocalSource }
  | { action: "resource"; kind: DispatchResource["kind"]; version?: DispatchResourceVersion };

export function DispatchPage() {
  const { session, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const [generation, reset] = useState(0);
  return <DispatchWorkspace key={JSON.stringify([scope, generation])} scope={scope} reset={() => reset(n => n + 1)} />;
}

function DispatchWorkspace({ scope, reset }: { scope: string; reset(): void }) {
  const { t } = useLocale();
  const context = useRentalOrderContext();
  const { api, session } = context;
  const [initialCost] = useState(() => readDispatchCostReference(context).pending);
  const [params, setParams] = useSearchParams();
  const [withdrawn, setWithdrawn] = useState<"permission" | "hidden">();
  const [completed, setLast] = useState<{ locationId: string; receipt: VerifiedDispatch }>();
  const [generation, refresh] = useState(0);
  const work = useDispatch(scope, reason => { setWithdrawn(reason); setLast(undefined); });
  const available = work.current() && !withdrawn;
  const directory = available && session.hasPermission("rental-os:station:view");
  const sites = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "dispatch-sites", scope], enabled: directory,
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false }, queryFn: ({ signal }) => api.locations({ signal }) });
  const calendar = useQuery({ ...rentalRecordRead, queryKey: ["rental-core", "dispatch-zone", scope], enabled: available && work.orders,
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false }, queryFn: ({ signal }) => api.businessSettings({ signal }) });
  const configuredZone = calendar.isSuccess && !calendar.isPlaceholderData ? calendar.data.calendar.timeZone : undefined;
  const zone = configuredZone && isValidTimeZone(configuredZone) ? configuredZone : "UTC";
  const assigned = session.user?.locationScope;
  const allowedIds = assigned?.mode === "selected" ? assigned.locationIds : undefined;
  const options = directory && sites.isSuccess && !sites.isPlaceholderData ? sites.data.filter(site => !allowedIds || allowedIds.includes(site.id))
    .map(site => ({ value: site.id, label: site.name + " · " + site.id })) : (allowedIds ?? []).map(id => ({ value: id, label: id }));
  const pending = work.pending;
  const canRecover = pending && work.allowed(pending.action) && (!allowedIds || allowedIds.includes(pending.locationId));
  const restoreCost = !params.toString() && initialCost && session.hasPermission(ACQUISITION_COST_VIEW)
    && (!allowedIds || allowedIds.includes(initialCost.locationId)) && !canRecover;
  const locationId = params.get("locationId") ?? (canRecover ? pending.locationId : restoreCost ? initialCost.locationId
    : options.length === 1 ? options[0].value : "");
  const valid = assetProfileId.safeParse(locationId).success && (!allowedIds || allowedIds.includes(locationId));
  const last = valid && completed?.locationId === locationId
    && (!pending || pending.operationId === completed.receipt.operationId) ? completed.receipt : undefined;
  const cleanupWarning = last?.referenceCleanupPending
    ? t("原结果已核实，本机提交定位尚未清理。请保留原操作号并继续核对原结果。") : "";
  const [typed, setTyped] = useState(locationId);
  const selectSite = (id: string) => {
    work.check();
    setLast(undefined);
    setParams(id ? { locationId: id } : {});
  };
  const change = (patch: Record<string, string | undefined>) => {
    work.check();
    const next = new URLSearchParams(params);
    if (valid) next.set("locationId", locationId);
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const complete = (receipt: VerifiedDispatch) => {
    work.check();
    setLast({ locationId, receipt });
    refresh(n => n + 1);
  };
  if (!available) return <CorePage title={t("配送与回收调度")}><Alert type="warning"
    title={t(withdrawn === "hidden" ? "返回页面后请重新读取调度，待核操作继续沿原号查询。" : "调度权限已变化")}
    action={<Button onClick={reset}>{t("重新读取")}</Button>} /></CorePage>;
  const open = (id: string, revision?: number) => change({ tab: "routes", routeId: id, revision: revision?.toString() });
  return <CorePage title={t("配送与回收调度")} summary={t("排程时区") + " · " + zone}>
    <RecordDetailStack>
      {work.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {pending && !work.busy && (canRecover && locationId === pending.locationId
        ? <Alert type="warning" title={t(last?.operationId === pending.operationId
          ? "原结果已核实，请继续核对本机提交定位" : "办理结果待核，请查询原操作")} description={pending.operationId}
        action={<ActionButton label={t("核对原操作")} disabled={work.blocked} onAction={async () => {
          const receipt = await work.run();
          complete(receipt);
          if (receipt.status === "committed" && receipt.action !== "resource") setParams({ locationId: pending.locationId, tab: "routes",
            routeId: receipt.id, revision: String(receipt.revision) });
        }} />} />
        : <Alert type="warning" title={t("有待核的调度操作，请在原授权范围核对。")}
            action={canRecover && <Button onClick={() => selectSite(pending.locationId)}>{t("回原调度地点")}</Button>} />)}
      {last && !work.busy && (last.status === "rejected" ? <Alert type="warning" title={t("本次调度未通过")}
        description={[t(last.message), last.operationId, cleanupWarning].filter(Boolean).join(" · ")} />
        : <Alert type="success" title={t(actionLabels[last.action]) + " · " + t("原操作已核实")}
          description={[last.id, t("修订") + " " + last.revision, last.operationId, cleanupWarning].filter(Boolean).join(" · ")}
          action={last.action !== "resource" && <Button onClick={() => open(last.id, last.revision)}>{t("查看本次修订")}</Button>} />)}
      <ListFilterBar>
        <ListFilterItem label={t("调度地点")} width="selectWide">{options.length ? <Select showSearch={{ optionFilterProp: "label" }}
          aria-label={t("调度地点")} placeholder={t("选择地点")} options={options} value={locationId || undefined} onChange={selectSite} />
          : <Input aria-label={t("地点编号")} placeholder={t("地点编号")} value={typed} maxLength={191} onChange={e => setTyped(e.target.value.trim())} />}</ListFilterItem>
        {!options.length && <Button disabled={!assetProfileId.safeParse(typed).success} onClick={() => selectSite(typed)}>{t("查询")}</Button>}
        <Button onClick={reset} disabled={work.busy}>{t("刷新")}</Button>
      </ListFilterBar>
      {work.orders && !calendar.isFetching && (!configuredZone || !isValidTimeZone(configuredZone)) &&
        <Alert type="warning" title={t("营业时区读取失败，时间以 UTC 显示。")}/>}
      {valid && <DispatchConnections key={JSON.stringify([scope, locationId])} work={work} locationId={locationId} zone={zone} />}
      {valid && !calendar.isFetching ? <DispatchContent key={JSON.stringify([params.toString(), locationId, generation, zone])}
        work={work} locationId={locationId} params={params} zone={zone} change={change} open={open} complete={complete}
        appointmentTimeZone={configuredZone}
        initialTab={restoreCost ? "costs" : undefined} />
        : !valid && <p>{t("请选择当前获权的调度地点")}</p>}
    </RecordDetailStack>
  </CorePage>;
}

function DispatchContent({ work, locationId, zone, params, change, open, complete, initialTab, appointmentTimeZone }: {
  work: DispatchWork; locationId: string; zone: string; params: URLSearchParams; change(values: Record<string, string | undefined>): void;
  open(id: string, revision?: number): void; complete(receipt: VerifiedDispatch): void; initialTab?: "costs";
  appointmentTimeZone?: string;
}) {
  const { t } = useLocale();
  const { session } = useRentalOrderContext();
  const { t: costText } = useDispatchCostText();
  const [editing, edit] = useState<Edit>();
  const tabs = [
    ...(work.orders || work.transfers ? [{ key: "sources", label: t(work.manage ? "待派与来源" : "运输来源") }] : []),
    ...(work.routes ? [{ key: "routes", label: t("任务与日程") }] : []),
    ...(session.hasPermission(ACQUISITION_COST_VIEW) ? [{ key: "costs", label: costText("运输成本") }] : []),
    ...(work.resources ? Object.entries(resourceLabels).map(([key, label]) => ({ key, label: t(label) })) : [])
  ];
  const tab = tabs.find(row => row.key === params.get("tab"))?.key ?? tabs.find(row => row.key === initialTab)?.key ?? tabs[0]?.key;
  const id = params.get("routeId");
  const route = dispatchRouteKey.safeParse({ routeId: id, revision: params.has("revision") ? Number(params.get("revision")) : undefined });
  const blocked = !!work.pending || work.busy || work.blocked;
  const props = { work, locationId, zone, complete, close: () => edit(undefined) };
  if (!tab) return <Alert type="warning" title={t("当前没有可读的调度来源或任务")} />;
  return <RecordDetailStack>
    <Tabs activeKey={tab} items={tabs} onChange={tab => change({ tab, routeId: undefined, revision: undefined,
      source: undefined, sourceOrderId: undefined, assetId: undefined, transferId: undefined })} />
    {tab === "sources" && <DispatchSources work={work} locationId={locationId} zone={zone}
      allowAppointmentCorrection appointmentTimeZone={appointmentTimeZone}
      params={params} routes={work.routes ? (orderId, routeId) => change({ tab: "routes", orderId, after: undefined, state: undefined,
        driverId: undefined, capacityId: undefined, revision: undefined, routeId }) : undefined}
      choose={!blocked && work.manage && zone && work.orders ? initial => edit({ action: "new", initial }) : undefined} />}
    {tab === "routes" && (id ? <>
      <Button onClick={() => change({ routeId: undefined, revision: undefined })}>{t("返回任务清单")}</Button>
      {route.success ? <DispatchRouteDetails work={work} locationId={locationId} zone={zone} id={id} revision={route.data.revision}
        open={open} edit={blocked ? undefined : edit} /> : <Alert type="warning" title={t("请核对路线筛选条件")} />}
    </> : <DispatchRoutes work={work} locationId={locationId} zone={zone} params={params} change={change} open={open} />)}
    {tab === "costs" && <DispatchCosts work={work} locationId={locationId} zone={zone} costId={params.get("costId") ?? undefined}
      costRevision={params.get("costRevision") ?? undefined} />}
    {(tab === "driver" || tab === "capacity") && <DispatchResources work={work} kind={tab} locationId={locationId} zone={zone}
      schedule={work.routes ? id => change({ tab: "routes", state: "active", after: undefined, orderId: undefined,
        driverId: tab === "driver" ? id : undefined, capacityId: tab === "capacity" ? id : undefined,
        routeId: undefined, revision: undefined, source: undefined, sourceOrderId: undefined }) : undefined}
      edit={!blocked && work.allowed("resource") ? version => edit({ action: "resource", kind: tab, version }) : undefined} />}
    {editing?.action === "resource" && <ResourceEditor {...props} kind={editing.kind} version={editing.version} />}
    {editing?.action === "new" && <DispatchPlanner {...props} initial={editing.initial} />}
    {editing?.action === "assign" && <DispatchPlanner {...props} route={editing.route} />}
    {editing?.action === "relief_assign" && <DispatchReliefPlanner {...props} route={editing.route} />}
    {editing?.action === "relief_cancel" && <DispatchReliefCancellation {...props} route={editing.route} />}
    {editing && (editing.action === "cancel" || editing.action === "receive_return") && <RouteClosure {...props} action={editing.action} route={editing.route} />}
  </RecordDetailStack>;
}
