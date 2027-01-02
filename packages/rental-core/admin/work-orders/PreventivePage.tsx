/** 预防性养护沿当前经营空间选地点。历史修订只读，已发布版与新草稿分别读取和办理。 */
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router-dom";
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { CorePage, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, DataTableText, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { assetProfileId, type PreventiveDue, type PreventiveList, type PreventiveView } from "@rental-os/rental-core";
import { rentalRecordRead } from "../orders/page-context";
import { rentalAssetLocation, RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { PREVENTIVE_PAGES, rentalWorkOrderLocation } from "./pages";
import { pmActions } from "./preventive-messages";
import { PreventiveDraft } from "./PreventiveDraft";
import { PreventiveObservations, PreventiveVersionFacts } from "./PreventiveFacts";
import { canArrange, PreventiveArrange, PreventivePublish } from "./PreventiveDecision";
import { PreventiveReview } from "./PreventiveReview";
import { PreventiveMaterials } from "./PreventiveMaterials";
import { PreventiveSchedule } from "./PreventiveSchedule";
import { planIdValid, usePreventiveOperation, type PreventiveContext, type PreventiveOperation, type PreventiveResultRecord } from "./usePreventiveOperation";

export type Destination = { planId?: string; workId?: string; assetId?: string; controlId?: string; revision?: number; action?: string;
  cycle?: string; startAt?: string; planRevision?: number; execution?: number };
const queryDefaults = { ...rentalRecordRead, meta: { liveRefresh: false }, refetchOnWindowFocus: false, refetchOnReconnect: false };

function Directory({ operation, locationId, after, change, open, schedule }: {
  schedule: boolean;
  operation: PreventiveOperation; locationId: string; after?: string; change(location: string, after?: string): void; open(to: Destination): void;
}) {
  const { t } = useLocale(), { compact, toggle } = useCompactList();
  const { catalog, orders } = operation.context;
  const host = useCorePageHost();
  const [input, setInput] = useState(locationId), [keyword, setKeyword] = useState("");
  const canListLocations = orders.session.hasPermission("rental-os:station:view");
  const sites = useQuery({ ...queryDefaults, queryKey: ["rental-core", "preventive-sites", catalog.scopeKey],
    queryFn: () => operation.protect(() => catalog.api.locations()), enabled: canListLocations });
  const locations = sites.isSuccess && sites.fetchStatus === "idle" && !sites.isPlaceholderData ? sites.data : undefined;
  const valid = assetProfileId.safeParse(locationId).success && (schedule || !after || planIdValid(after));
  const list = useQuery({ ...queryDefaults, queryKey: ["rental-core", "preventive-list", catalog.scopeKey, locationId, after], enabled: valid && !schedule,
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.list({ locationId, ...(after && { after }) });
      if (result.rows.some(row => row.locationId !== locationId || !planIdValid(row.planId))
        || new Set(result.rows.map(row => row.planId)).size !== result.rows.length
        || result.nextAfter && (!planIdValid(result.nextAfter) || result.nextAfter === after)) throw new Error(t("养护原件读取失败"));
      return result;
    }) });
  const data = list.isSuccess && list.fetchStatus === "idle" && !list.isPlaceholderData ? list.data : undefined;
  const rows = data?.rows.filter(row => [row.name, row.planId].join(" ").toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase())) ?? [];
  const record = (row: PreventiveList["rows"][number]) => <Button type="link" onClick={() => open({ planId: row.planId })}>{row.name}</Button>;
  const revision = (row: PreventiveList["rows"][number]) => t(pmActions[row.action]) + " · " + row.revision;
  return <RecordDetailStack>
    <ListFilterBar>
      {locations ? <ListFilterItem label={t("履约地点")}><Select allowClear showSearch optionFilterProp="label" value={locationId || undefined}
        options={locations.map(item => ({ value: item.id, label: item.name + " · " + item.code }))} onChange={value => change(value ?? "")} /></ListFilterItem>
        : <><ListFilterItem label={t("地点编号")}><Input allowClear maxLength={191} value={input} onChange={e => setInput(e.target.value)} /></ListFilterItem>
          <Button disabled={!assetProfileId.safeParse(input.trim()).success} onClick={() => change(input.trim())}>{t("查询")}</Button></>}
      {!schedule && <ListFilterItem width="search"><Input allowClear value={keyword} aria-label={t("在本页查找养护计划")} placeholder={t("在本页查找养护计划")} onChange={e => setKeyword(e.target.value)} /></ListFilterItem>}
      {!schedule && valid && <ActionButton label={t("刷新")} variant="secondary" pending={list.isFetching} onAction={() => list.refetch({ throwOnError: true })} />}
      {!schedule && valid && operation.allowed("draft") && <Button type="primary" disabled={operation.disabled || !data || !locations && input.trim() !== locationId} onClick={() => open({ action: "new" })}>{t("新建养护计划")}</Button>}
    </ListFilterBar>
    {!locationId ? <p>{t("请选择履约地点查看养护计划。")}</p> : !valid ? <Alert type="warning" title={t("请核对养护地点和目录页码")}
      action={<Button onClick={() => change("")}>{t("重置")}</Button>} /> : schedule ? !locations && input.trim() !== locationId
        ? <p role="status">{t("筛选已变化，请重新查询")}</p>
        : <PreventiveSchedule key={JSON.stringify([catalog.scopeKey, locationId])} operation={operation} locationId={locationId} open={open}
          controls={host.canAccess("rental", RENTAL_CATALOG_PAGES.controls.permissions)} assets={host.canAccess("rental", RENTAL_CATALOG_PAGES.assetDetail.permissions)} />
        : <ListSection title={t("计划目录")} extra={toggle}>
      {list.isError && <Alert type="error" title={t("养护原件读取失败")} />}
      <Table rowKey="planId" dataSource={rows} loading={list.isFetching} pagination={false} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "name", label: "计划名称", value: record(row), wide: true }, { key: "id", label: "养护计划编号", value: row.planId, wide: true },
          { key: "revision", label: "最新修订", value: revision(row) }, { key: "active", label: "生效版", value: row.activeRevision ?? t("未启用") },
          { key: "at", label: "登记时间", value: row.recordedAt, wide: true }
        ]} /> : undefined} columns={[
          { title: t("计划名称"), render: (_, row) => <DataTableText primary={record(row)} secondary={row.planId} /> },
          { title: t("最新修订"), render: (_, row) => revision(row) }, { title: t("生效版"), render: (_, row) => row.activeRevision ?? t("未启用") },
          { title: t("登记时间"), dataIndex: "recordedAt" }
        ]} />
      {after && <Button onClick={() => change(locationId)}>{t("回到首批")}</Button>}
      {data?.nextAfter && <Button onClick={() => change(locationId, data.nextAfter!)}>{t("读取下一批")}</Button>}
    </ListSection>}
  </RecordDetailStack>;
}

function AutomaticReceipt({ row, operation, open }: { row: PreventiveDue; operation: PreventiveOperation; open(target: Destination): void }) {
  const { t } = useLocale();
  const query = useQuery({ ...queryDefaults, enabled: false, gcTime: 0, retry: false,
    queryKey: ["rental-core", "preventive-automatic", operation.context.catalog.scopeKey, row.target.id, row.automaticOperationId],
    queryFn: () => operation.protect(() => operation.api.automaticOriginal(row)) });
  const receipt = query.isSuccess && !query.isPlaceholderData && !query.isFetching ? query.data : undefined;
  return <>
    <ActionButton label={t("核对自动建单")} variant="secondary" pending={query.isFetching}
      onAction={() => query.refetch({ throwOnError: true })} />
    {receipt?.status === "unknown" && <span role="status">{t("尚未查到确定结果，请按原号继续核对。")}</span>}
    {receipt?.status === "rejected" && <Alert type="warning" title={t("自动建单未通过")} description={t(receipt.message)} />}
    {receipt?.status === "committed" && <Button type="link" onClick={() => open({ workId: receipt.workOrderId })}>
      {t("自动创建的原工单")} · {receipt.workOrderId}</Button>}
  </>;
}

function Plan({ view, operation, open, reload, historical }: { view: PreventiveView; operation: PreventiveOperation;
  open(target: Destination): void; reload(): Promise<unknown>; historical: boolean;
}) {
  const { t } = useLocale();
  const host = useCorePageHost();
  const { latest, active, preview } = view;
  const { planId, revision } = latest;
  return <RecordDetailStack>
    <ListSection title={latest.plan.name} extra={<ActionButton label={t("刷新")} variant="secondary" onAction={reload} />}>
      <PreventiveVersionFacts version={latest} />
      <ListFilterBar>
        {revision > 1 && <Button onClick={() => open({ planId, revision: revision - 1 })}>{t("查看上一修订")}</Button>}
        {historical && <Button onClick={() => open({ planId })}>{t("返回最新修订")}</Button>}
        {!historical && operation.allowed("draft") && <Button disabled={operation.disabled} onClick={() => open({ planId, action: "edit" })}>{t("修订养护计划")}</Button>}
        {!historical && latest.action === "draft" && operation.allowed("activate") && <Button type="primary" disabled={operation.disabled}
          onClick={() => open({ planId, action: "activate" })}>{t("启用前复核")}</Button>}
      </ListFilterBar>
    </ListSection>
    {historical && <Alert type="info" title={t("历史修订仅供追溯，到期依据请回当前生效版核对。")} />}
    {!historical && active && preview && <>
      <ListSection title={[t("生效版"), active.revision, active.plan.name].join(" · ")}>
        {active.revision !== revision && <PreventiveVersionFacts version={active} />}
        <ListFilterBar>
          {operation.allowed("scan") && <Button disabled={operation.disabled} onClick={() => open({ planId, action: "scan" })}>{t(pmActions.scan)}</Button>}
          {operation.allowed("disable") && !active.plan.projects.some(project => project.mandatory) &&
            <Button danger disabled={operation.disabled} onClick={() => open({ planId, action: "disable" })}>{t(pmActions.disable)}</Button>}
        </ListFilterBar>
      </ListSection>
      <PreventiveObservations preview={preview} title={t("到期与原工单")} projects={active.plan.projects} actions={row => <>
        {row.target.kind === "asset" && host.canAccess("rental", RENTAL_CATALOG_PAGES.assetDetail.permissions) &&
          <Button type="link" onClick={() => open({ assetId: row.target.id })}>{t("查看养护档案")}</Button>}
        {row.workOrderId && <Button type="link" onClick={() => open({ workId: row.workOrderId! })}>{t("养护项目与验收")}</Button>}
        {row.automaticOperationId && <AutomaticReceipt row={row} operation={operation} open={open} />}
        {operation.allowed("arrange") && canArrange(row) && <Button disabled={operation.disabled}
          onClick={() => open({ planId, action: "arrange", cycle: row.cycleId })}>{t(pmActions.arrange)}</Button>}
      </>} />
    </>}
  </RecordDetailStack>;
}

export function PreventivePage(context: PreventiveContext) {
  const { planId, workId } = useParams<{ planId: string; workId: string }>();
  const [params] = useSearchParams();
  return <Workspace key={JSON.stringify([context.catalog.scopeKey, planId, workId, params.toString()])} context={context} planId={planId} workId={workId} />;
}

function Workspace({ context, planId, workId }: { context: PreventiveContext; planId?: string; workId?: string }) {
  const { t } = useLocale(), host = useCorePageHost(), { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const operation = usePreventiveOperation(context), client = useQueryClient();
  const [completed, setCompleted] = useState<{ target: Destination; recovery: boolean }>();
  const locationId = params.get("locationId") ?? "", after = params.get("after") ?? undefined;
  const action = params.get("action"), revision = params.has("revision") ? Number(params.get("revision")) : undefined;
  const schedule = action === "schedule" && !planId && !workId;
  const validId = !!planId && planIdValid(planId) && (revision === undefined || Number.isSafeInteger(revision) && revision > 0 && revision <= 2147483647);
  const canRead = operation.allowed() && host.canAccess("rental", PREVENTIVE_PAGES.plans.permissions);
  const detail = useQuery({ ...queryDefaults, enabled: canRead && validId,
    queryKey: ["rental-core", "preventive-plan", context.catalog.scopeKey, planId, revision, locationId],
    queryFn: () => operation.protect(async () => {
      const result = await operation.api.detail(planId!, revision);
      const { latest, active, preview } = result;
      if (latest.planId !== planId || revision !== undefined && latest.revision !== revision || locationId && latest.plan.locationId !== locationId
        || active && (active.planId !== planId || active.plan.locationId !== latest.plan.locationId || active.action !== "activate")
        || revision === undefined && !!active !== !!preview || preview && (preview.revision !== active?.revision || preview.planId !== planId
          || preview.rows.some(row => row.target.locationId !== latest.plan.locationId) || new Set(preview.rows.map(row => row.cycleId)).size !== preview.rows.length))
        throw new Error(t("养护原件读取失败"));
      return result;
    }) });
  const view = canRead && validId && detail.isSuccess && detail.fetchStatus === "idle" && !detail.isPlaceholderData ? detail.data : undefined;
  const change = (location: string, cursor?: string) => {
    operation.check();
    setParams({ ...(location && { locationId: location }), ...(cursor && { after: cursor }), ...(schedule && { action: "schedule" }) }, { replace: true });
  };
  const open = ({ planId: plan, workId: order, assetId, controlId, revision, action, cycle, startAt, planRevision, execution }: Destination, recovery = false) => {
    operation.check();
    if (controlId && assetId) {
      const page = RENTAL_CATALOG_PAGES.controls;
      if (host.canAccess("rental", page.permissions)) host.navigate(resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id })
        + "?" + new URLSearchParams({ assetId, controlId }));
      return;
    }
    if (assetId) {
      const target = rentalAssetLocation(assetId);
      const assetPage = host.pages.get(corePageKey(target.coreId, target.pageId));
      if (assetPage && host.canAccess(target.coreId, assetPage.definition.permissions))
        host.navigate(resolveCorePageLocation(host.pages, target) + "?tab=preventive");
      return;
    }
    const page = plan ? PREVENTIVE_PAGES.detail : order ? PREVENTIVE_PAGES.work : PREVENTIVE_PAGES.plans;
    if (!host.canAccess("rental", page.permissions)) return;
    const location = locationId || view?.latest.plan.locationId;
    const next = new URLSearchParams();
    if (location && !recovery) next.set("locationId", location);
    if (after && !recovery && action !== "schedule") next.set("after", after);
    if (planRevision !== undefined) next.set("planRevision", String(planRevision));
    if (execution !== undefined) next.set("execution", String(execution));
    if (startAt) next.set("startAt", startAt);
    if (revision) next.set("revision", String(revision));
    if (action) next.set("action", action);
    if (cycle) next.set("cycle", cycle);
    const path = resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id,
      params: plan ? { planId: plan } : order ? { workId: order } : {} });
    host.navigate(path + (next.size ? "?" + next : ""));
  };
  const openWork = () => {
    operation.check();
    const target = rentalWorkOrderLocation(workId);
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    if (page && host.canAccess(target.coreId, page.definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, target));
  };
  const complete = async (result: PreventiveResultRecord, recovery = false) => {
    operation.check();
    const content = [t(pmActions[result.action]), result.operationId, "planId" in result ? t("新增到期待办数") + " " + result.opened : result.workOrderId];
    if ("lotProgress" in result && result.lotProgress) {
      const { acceptedQuantity, remainingQuantity, unit } = result.lotProgress;
      if (result.acceptedNow !== undefined) content.push(t("本次通过数量") + " " + result.acceptedNow + " " + unit);
      content.push(t("本期累计通过") + " " + acceptedQuantity + " " + unit, t("本期剩余") + " " + remainingQuantity + " " + unit);
    }
    message.success(content.join(" · "));
    if ("planId" in result) {
      if (!action && !revision && result.planId === planId) { await detail.refetch(); return; }
      setCompleted({ target: { planId: result.planId }, recovery });
    } else {
      await client.invalidateQueries({ queryKey: ["rental-core", "work-orders", context.work.scopeKey], refetchType: "none" });
      operation.check();
      if (result.workOrderId === workId) await client.invalidateQueries({ queryKey: ["rental-core", "preventive-work", context.catalog.scopeKey, workId] });
      else setCompleted({ target: { workId: result.workOrderId }, recovery });
    }
  };
  // 先收起已保存表单，再从原收据打开对应计划或工单。
  useEffect(() => {
    if (canRead && completed) open(completed.target, completed.recovery);
  }, [completed, canRead]);
  if (!canRead) return <CorePage title={t("预防性养护")}><Alert type="warning" title={t("养护计划或原工单读取受限")} /></CorePage>;
  if (completed) return <CorePage title={t("预防性养护")}><Button onClick={() => open(completed.target, completed.recovery)}>{t("查看详情")}</Button></CorePage>;
  const materials = workId && action === "materials";
  const title = schedule ? "养护日程" : materials ? "用料与外协" : workId ? "养护项目与验收" : planId ? "养护计划详情" : action === "new" ? "新建养护计划" : "预防性养护";
  const due = view?.preview?.rows.find(item => item.cycleId === params.get("cycle"));
  const unavailable = <Alert type="warning" title={t("当前修订不可办理，请重新读取原计划。")} />;
  const planPanel = (data: PreventiveView) => {
    if (action && revision) return unavailable;
    if (!action) return <Plan view={data} open={open} operation={operation} historical={revision !== undefined} reload={() => detail.refetch({ throwOnError: true })} />;
    if (action === "edit" && operation.allowed("draft")) return <PreventiveDraft operation={operation} locationId={data.latest.plan.locationId} version={data.latest} onComplete={complete} />;
    if (params.has("planRevision") && params.get("planRevision") !== String(action === "arrange" ? due?.pendingRevision : data.active?.revision)) return unavailable;
    if (action === "activate" || action === "scan" || action === "disable") return <PreventivePublish operation={operation} view={data} action={action} onComplete={complete} />;
    if (action === "arrange" && due && (!params.has("execution") || params.get("execution") === String(due.executionRevision)))
      return <PreventiveArrange operation={operation} view={data} due={due} startAt={params.get("startAt") ?? undefined} onComplete={complete} />;
    return unavailable;
  };
  return <CorePage title={t(title)} actions={[
    ...(!schedule ? [{ id: "schedule", kind: "open" as const, slot: "navigation" as const, label: t("养护日程"), open: () => open({ action: "schedule" }) }] : []),
    ...(workId && !materials && assetProfileId.safeParse(workId).success ? [{ id: "materials", kind: "open" as const, slot: "tools" as const,
      label: t("用料与外协"), open: () => open({ workId, action: "materials" }) }] : []),
    ...(planId && (action || revision) ? [{ id: "latest", kind: "open" as const, slot: "navigation" as const, label: t("返回最新修订"), open: () => open({ planId }) }] : []),
    ...(planId || workId || action ? [{ id: "directory", kind: "open" as const, slot: "navigation" as const, label: t("计划目录"), open: () => open({}) }] : [])
  ]}>
    <RecordDetailStack>
      {operation.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {operation.pending && <Alert type="warning" title={t("办理结果待核，请查询原操作")} description={[t(pmActions[operation.pending.action]), operation.pending.operationId].join(" · ")}
        action={<ActionButton label={t("核对原操作")} variant="secondary" pending={operation.busy} onAction={async () => { await complete(await operation.run(), true); }} />} />}
      {workId ? assetProfileId.safeParse(workId).success ? materials ? <PreventiveMaterials operation={operation} workId={workId} openWork={openWork}
        openProjects={() => open({ workId })} openOriginal={id => open({ workId: id, action: "materials" }, true)} />
        : <PreventiveReview operation={operation} workOrderId={workId} onComplete={complete} openWork={openWork}
        openAsset={host.canAccess("rental", RENTAL_CATALOG_PAGES.assetDetail.permissions) ? assetId => open({ assetId }) : undefined}
        openControl={host.canAccess("rental", RENTAL_CATALOG_PAGES.controls.permissions) ? (assetId, controlId) => open({ assetId, controlId }) : undefined}
        openPlan={(planId, revision) => open({ planId, revision })} /> : unavailable
        : planId ? !validId ? unavailable : view ? planPanel(view) : <Alert type={detail.isError ? "error" : "info"}
          title={t(detail.isError ? "养护原件读取失败" : "正在读取原件")} action={detail.isError ? <ActionButton variant="secondary" label={t("重新读取")}
            onAction={() => detail.refetch({ throwOnError: true })} /> : undefined} />
          : action && !schedule ? action === "new" && operation.allowed("draft") && assetProfileId.safeParse(locationId).success
            ? <PreventiveDraft operation={operation} locationId={locationId} onComplete={complete} /> : unavailable
            : <Directory operation={operation} locationId={locationId} after={after} change={change} open={open} schedule={schedule} />}
    </RecordDetailStack>
  </CorePage>;
}
