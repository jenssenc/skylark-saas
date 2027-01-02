/** 退出单从原资产或批次进入，目录保留筛选和游标。原操作可独立于当前列表恢复。 */
import { useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation } from "@rental-os/core-contracts";
import { CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, App, Button, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { ASSET_EXIT_CONFLICTS, ASSET_EXIT_FUND_STATUSES, ASSET_EXIT_STATUSES, ASSET_EXIT_TYPES, AssetExitListQuerySchema, type AssetExitAction,
  type AssetExitCommand, type AssetExitKind, type AssetExitListQuery, type AssetExitReceipt, type AssetExitRecord } from "@rental-os/rental-core";
import { businessDateBinding, businessInstantValid } from "../business-date";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { AssetExitDetails, ExitSource, ExitStatus, exitConflictLabels, exitStates, funding } from "./AssetExitDetails";
import { AssetExitEditor, exitActions, exitEditLabel, exitTypes, receiptLimit, type ExitEdit } from "./AssetExitEditor";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { useAssetOperation } from "./useAssetOperation";
import { parseExitReference, type ExitRef } from "./asset-exit-reference";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export function AssetExitsPage(context: RentalCatalogPageContext) {
  const { exitId } = useParams(), [params, setParams] = useSearchParams(), { t } = useLocale();
  const listParams = new URLSearchParams(params);
  const entry = params.get("cashEntry"), returned = params.get("returnEntryId");
  // 流水定位只筛选已获权的退出详情，不能作为清单或服务端筛选条件。
  if (exitId) {
    listParams.delete("cashEntry");
    listParams.delete("returnEntryId");
  }
  const filters = AssetExitListQuerySchema.safeParse(Object.fromEntries(listParams));
  if (!filters.success || new Set(params.keys()).size !== params.size || exitId && !uuid.test(exitId)
    || entry !== null && !uuid.test(entry) || returned !== null && (!filters.data.claimId || entry !== null || !uuid.test(returned)))
    return <CorePage title={t("资产退出")}><Alert type="warning" title={t("资产退出筛选无效")}
    action={<Button onClick={() => setParams({})}>{t("清空筛选")}</Button>} /></CorePage>;
  return <Exits key={JSON.stringify([context.scopeKey, exitId, filters.data])} context={context} exitId={exitId} filters={filters.data} />;
}

function Exits({ context, exitId, filters }: { context: RentalCatalogPageContext; exitId?: string; filters: AssetExitListQuery }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { message } = App.useApp();
  const { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams(), [targetId, setTargetId] = useState(filters.targetId ?? "");
  const [claimId, setClaimId] = useState(filters.claimId ?? "");
  const { api, scopeKey, actorId } = context;
  const [editing, setEditing] = useState<ExitEdit>(), [receipt, setReceipt] = useState<Exclude<AssetExitReceipt, { status: "unknown" }>>();
  const submitted = useRef<string | undefined>(undefined);
  const [denied, setDenied] = useState(false);
  const mayRead = () => !!scopeKey && scopeKey === context.currentScopeKey() && host.canAccess("rental", RENTAL_CATALOG_PAGES.exits.permissions);
  const has = (resource: string, action: string) => host.canAccess("rental", [{ resource, action }]);
  const canReadCash = () => (has("asset.exit", "view") || has("asset.exit", "cash")) && (has("finance", "view") || has("finance", "reconcile"));
  const canReadOrigin = host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitions.permissions);
  const canReadTarget = (kind: AssetExitKind) => kind === "asset"
    ? (has("asset", "view") || has("asset", "manage")) && (has("asset.profile", "view") || has("asset.profile", "manage"))
    : has("asset.batch", "view") || has("asset.batch", "manage");
  const visible = (row: AssetExitRecord) => canReadTarget(row.fields.target.kind) && (!row.funds || canReadCash())
    && (!row.fields.sale || canReadCash() || has("asset.exit", "manage") || has("asset.exit", "approve"));
  const matchesTime = (value: { historical: boolean; observedAt: string }) => value.historical === !!filters.asOf
    && Number.isFinite(Date.parse(value.observedAt)) && (!filters.asOf || Date.parse(value.observedAt) === Date.parse(filters.asOf));
  const allowed = (edit: ExitEdit) => {
    if (!mayRead() || denied || !actorId || filters.asOf) return false;
    const exit = (action: string) => has("asset.exit", action);
    if (edit.action === "propose") return exit("manage") && !!edit.source.remainingQuantity && edit.source.remainingQuantity > 0;
    const { record, conflicts } = edit.view, { status, approval, funds } = record;
    const inReview = status === "proposed" || status === "blocked" || status === "checked";
    switch (edit.action) {
      case "check": return inReview && exit("manage");
      case "cancel": return (inReview || status === "approved") && exit("manage");
      case "approve": return status === "checked" && !conflicts.length && record.createdBy !== actorId && exit("approve");
      case "reject": return inReview && record.createdBy !== actorId && exit("approve");
      case "dispose": return status === "approved" && !!approval && Date.parse(approval.validUntil) > Date.now()
        && approval.revision === record.revision && !conflicts.length && has("asset", "manage") && exit("dispose");
      default: {
        const { cash } = edit.view;
        if (status !== "disposed" || !funds || !cash || !exit("cash") || !canReadCash()) return false;
        if (edit.action !== "receive") return (receiptLimit(edit.view, edit.original) ?? 0) > 0;
        const { reversal } = edit;
        return funds.outstanding > 0 && (!reversal || reversal.action === "reverse" && cash.includes(reversal)
          && cash.some(row => row.action === "receive" && row.id === reversal.originalReceiptId)
          && !cash.some(row => row.correctsReversalId === reversal.id));
      }
    }
  };
  const original = useAssetOperation<ExitRef, AssetExitReceipt>(context, {
    name: "asset-exit", parse: parseExitReference, current: mayRead,
    onDenied: () => { setDenied(true); setReceipt(undefined); setEditing(undefined); },
    original: ref => api.exitReceipt(ref.id, ref.action, ref.operationId),
    matches: (ref, value) => ref.id === value.id && ref.action === value.action && (value.status === "committed"
      ? value.revision === ref.expectedRevision + 1 && ASSET_EXIT_STATUSES.includes(value.exitStatus)
      : value.status === "rejected" && value.expectedRevision === ref.expectedRevision && !!value.message
        && (value.conflictCodes === undefined || Array.isArray(value.conflictCodes) && value.conflictCodes.length > 0
          && value.conflictCodes.every(code => ASSET_EXIT_CONFLICTS.includes(code))))
  });
  const { pending, busy } = original;
  const blocked = !!pending || busy || original.blocked;
  const base = { retry: false, refetchOnWindowFocus: !editing, refetchOnReconnect: !editing, refetchOnMount: "always" as const, gcTime: 0, meta: { liveRefresh: false } };
  const list = useQuery({ ...base, queryKey: ["rental-core", "exits", scopeKey, filters], enabled: mayRead() && !exitId,
    queryFn: async ({ signal }) => {
      const value = await api.exits(filters, { signal });
      if (signal.aborted || !mayRead() || !matchesTime(value) || value.after !== (filters.after ?? null) || value.rows.some(row => filters.kind && row.fields.target.kind !== filters.kind
        || filters.targetId && row.fields.target.id !== filters.targetId || filters.type && row.fields.type !== filters.type
        || filters.fundStatus && row.funds?.status !== filters.fundStatus || Date.parse(row.updatedAt) > Date.parse(value.observedAt)
        || filters.status && row.status !== filters.status || filters.locationId && row.fields.target.locationId !== filters.locationId))
        throw new Error(t("经营范围已变化"));
      return value;
    } });
  const read = useQuery({ ...base, queryKey: ["rental-core", "asset-exit", scopeKey, exitId, filters.asOf, filters.claimId, filters.kind, filters.targetId], enabled: mayRead() && !!exitId,
    queryFn: async ({ signal }) => {
      const value = await api.exit(exitId!, { signal }, { asOf: filters.asOf, claimId: filters.claimId });
      if (signal.aborted || !mayRead() || !matchesTime(value) || value.record.id !== exitId
        || filters.kind && value.record.fields.target.kind !== filters.kind
        || filters.targetId && value.record.fields.target.id !== filters.targetId
        || filters.claimId && !value.origins?.some(row => row.claimId === filters.claimId)
        || Date.parse(value.record.updatedAt) > Date.parse(value.observedAt)
        || value.cash?.some(row => Date.parse(row.recordedAt) > Date.parse(value.observedAt))) throw new Error(t("经营范围已变化"));
      return value;
    } });
  const mayPropose = !exitId && !filters.asOf && !filters.claimId && !claimId.trim() && !!filters.kind && canReadTarget(filters.kind)
    && !!filters.targetId && filters.targetId === targetId.trim() && mayRead() && has("asset.exit", "manage");
  const subject = useQuery({ ...base, queryKey: ["rental-core", "exit-source", scopeKey, filters.kind, filters.targetId], enabled: mayPropose,
    queryFn: async ({ signal }) => {
      const value = await api.exitSource(filters.kind!, filters.targetId!, { signal });
      if (signal.aborted || !mayRead() || value.target.kind !== filters.kind || value.target.id !== filters.targetId) throw new Error(t("经营范围已变化"));
      return value;
    } });
  const places = useQuery({ ...base, queryKey: ["rental-core", "exit-places", scopeKey], enabled: !exitId && mayRead() && has("station", "view"),
    queryFn: ({ signal }) => api.locations({ signal }) });
  const locations = places.isSuccess && !places.isPlaceholderData && has("station", "view") ? places.data.map(item => ({ label: item.name, value: item.id })) : [];
  const source = mayPropose && subject.isSuccess && !subject.isPlaceholderData && subject.fetchStatus === "idle" ? subject.data : undefined;
  const view = read.isSuccess && !read.isPlaceholderData && read.fetchStatus === "idle" ? read.data : undefined;
  const data = list.isSuccess && !list.isPlaceholderData && list.fetchStatus === "idle" ? list.data : undefined;
  const place = (id?: string | null) => locations.find(item => item.value === id)?.label ?? id;
  const destination = (row: AssetExitRecord) => place(row.fields.targetLocationId) ?? row.fields.recipient ?? "—";
  const updatedAt = (row: AssetExitRecord) => new Intl.DateTimeFormat(locale, {
    timeZone: data?.timeZone, dateStyle: "medium", timeStyle: "short"
  }).format(new Date(row.updatedAt));
  const result = exitId ? view : data;
  const binding = businessDateBinding(result?.timeZone, filters.asOf);
  const checkEdit = (edit: ExitEdit) => allowed(edit) && (edit.action === "propose" ? source === edit.source : view === edit.view);
  const live = useRef({ checkEdit, editing }); live.current = { checkEdit, editing };
  const navigate = (id?: string, originalReceipt = false) => {
    original.check();
    const next = new URLSearchParams(params);
    next.delete("cashEntry");
    next.delete("returnEntryId");
    if (originalReceipt) {
      // 原操作可能由另一页办理，不能套用当前清单的对象和历史时点。
      for (const field of ["claimId", "asOf", "kind", "targetId", "after"]) next.delete(field);
    }
    host.navigate(resolveCorePageLocation(host.pages, assetExitLocation(id)) + (next.size ? "?" + next.toString() : ""));
  };
  const change = (patch: AssetExitListQuery) => {
    original.check();
    if (busy || editing) return;
    const next = new URLSearchParams(params);
    next.delete("after");
    if ("claimId" in patch || "asOf" in patch) next.delete("returnEntryId");
    for (const [key, value] of Object.entries(patch)) value ? next.set(key, value) : next.delete(key);
    setParams(next, { replace: true });
  };
  const search = () => {
    const claim = canReadOrigin ? claimId.trim() : "";
    if (claim && !uuid.test(claim)) {
      message.warning(t("请核对原接收份额编号"));
      return;
    }
    change({ targetId: targetId.trim(), claimId: claim });
  };
  const refresh = async () => {
    original.check();
    if (exitId) await read.refetch({ throwOnError: true });
    else {
      await list.refetch({ throwOnError: true });
      if (mayPropose) await subject.refetch({ throwOnError: true });
    }
    original.check(); setDenied(false);
  };
  const finish = (result: Exclude<AssetExitReceipt, { status: "unknown" }>) => {
    original.check(); setReceipt(result);
    if (result.status === "rejected") {
      // 实际交接到办理之间可能新增占用。原收据只证明当时存在冲突，原业务入口必须按当前权限重读。
      if (result.conflictCodes?.length) {
        setEditing(undefined);
        if (exitId === result.id) void read.refetch();
      }
      throw new Error(t(result.message));
    }
    setEditing(undefined);
    if (!exitId || exitId === result.id) void refresh().catch(() => { /* 读取失败由原查询呈现，已核收据继续可见。 */ });
  };
  // 其他页面也可能持有待核操作。收据只能结束当前抽屉自己提交的那一笔。
  const ownPending = pending && submitted.current === pending.operationId;
  const recover = async () => {
    if (live.current.editing && !ownPending) throw new Error(t("请先核对原操作"));
    finish(await original.run());
  };
  const submit = async (command: AssetExitCommand) => {
    if (!editing) throw new Error(t("退出单已变化，请重新核对"));
    const id = editing.action === "propose" ? crypto.randomUUID() : editing.view.record.id;
    const ref = { id, operationId: command.operationId, action: editing.action, expectedRevision: command.expectedRevision };
    setReceipt(undefined);
    const response = await original.run({ ref, assertWrite: () => {
      if (live.current.editing !== editing || !live.current.checkEdit(editing)) throw new Error(t("退出单已变化，请重新核对"));
      submitted.current = ref.operationId;
    }, send: () => api.exitCommand(id, editing.action, command) });
    finish(response);
  };
  const control = (edit: ExitEdit) => checkEdit(edit) && <Button disabled={blocked} onClick={() => {
    original.check();
    if (live.current.checkEdit(edit)) { submitted.current = undefined; setEditing(edit); }
  }}>{t(exitEditLabel(edit))}</Button>;
  // 同一账号仍可打开退出页时，原资产、定价和资金权限也可能刚被收回。
  if (!mayRead() || denied || view && !visible(view.record) || data?.rows.some(row => !visible(row))
    || !canReadOrigin && filters.claimId || !canReadCash() && filters.fundStatus)
    return <CorePage title={t("资产退出")}><Alert type="warning" title={t("经营读取受限")}
    action={mayRead() && <><ActionButton label={t("刷新")} onAction={refresh} />
      {!!params.size && <Button onClick={() => setParams({})}>{t("清空筛选")}</Button>}</>} /></CorePage>;
  return <CorePage title={t(exitId ? "退出单详情" : "资产退出")} actions={[
    ...(exitId ? [{ id: "list", kind: "open" as const, label: { default: t("返回退出清单") }, slot: "navigation" as const, open: () => navigate() }] : []),
    { id: "refresh", kind: "command", slot: "tools", label: { default: t("刷新") }, execute: refresh, pending: read.isFetching || list.isFetching, disabled: !!editing }
  ]}>
    <RecordDetailStack>
      {original.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {pending && <Alert type="warning" title={t("办理结果待核，请查询原操作")} description={[pending.id, t(exitActions[pending.action]), pending.operationId].join(" · ")}
        action={<ActionButton label={t("核对原操作")} disabled={original.blocked || !!editing && !ownPending} pending={busy} onAction={recover} />} />}
      {receipt && <Alert type={receipt.status === "committed" ? "success" : "error"}
        title={receipt.status === "committed" ? t("已核实原操作") : receipt.conflictCodes?.length
          ? t(receipt.action === "dispose" ? "交接时点至办理时存在冲突" : "审批时存在冲突") : t(receipt.message)}
        description={<>
          {receipt.status === "rejected" && !!receipt.conflictCodes?.length && <div>
            {receipt.conflictCodes.map(code => t(exitConflictLabels[code])).join("、")} · {t("请按最新退出单核对原业务和办理时点。")}
          </div>}
          {[receipt.id, t(exitActions[receipt.action]), receipt.operationId, ...(receipt.status === "committed" ? [t(exitStates[receipt.exitStatus])] : [])].join(" · ")}
        </>}
        action={(receipt.status === "committed" || !!receipt.conflictCodes?.length) && exitId !== receipt.id &&
          <Button onClick={() => navigate(receipt.id, true)}>{t("查看详情")}</Button>} />}
      {(result || filters.asOf || filters.claimId) && <ListFilterBar>
        {result && <ListFilterItem label={t("截至时点") + " · " + result.timeZone} active={!!filters.asOf} priority width="dateRange">
          <DatePicker aria-label={t("截至时点")} {...binding.getValueProps(filters.asOf)} disabled={busy || !!editing}
            placeholder={t("实时预览") + " · " + result.timeZone} needConfirm showTime format="YYYY-MM-DD HH:mm:ss" showNow={false}
            onChange={value => {
              const asOf = binding.getValueFromEvent(value);
              if (asOf && (!businessInstantValid(asOf) || Date.parse(asOf) > Date.now())) {
                message.warning(t("请选择已发生且含时区的核算时点"));
                return;
              }
              change({ asOf });
            }} />
        </ListFilterItem>}
        {filters.asOf && <ListFilterItem kind="action"><Button disabled={!!editing || busy} onClick={() => change({ asOf: undefined })}>{t("实时预览")}</Button></ListFilterItem>}
        {filters.claimId && <ListFilterItem kind="action"><Button disabled={!!editing || busy} onClick={() => change({ claimId: undefined })}>{t("清空筛选")} · {t("原接收份额")}</Button></ListFilterItem>}
      </ListFilterBar>}
      {filters.asOf && <Alert type="info" title={t("截至时点") + " · " + filters.asOf} description={t("历史版本仅供核对，办理请返回实时预览。")} />}
      {filters.claimId && <Alert type="info" title={t("原接收份额") + " · " + filters.claimId} description={t("处置款按整张退出单显示，不能按来源重复汇总。")} />}
      {exitId ? <QueryState loading={read.isFetching || read.isPending} error={read.error} onRetry={refresh}>
        {view && <AssetExitDetails context={context} view={view} control={control} check={original.check} />}
      </QueryState> : <>
        <ListFilterBar>
          <ListFilterItem><Select allowClear aria-label={t("经营对象")} placeholder={t("经营对象")} value={filters.kind}
            options={[{ value: "asset", label: t("单件资产") }, { value: "lot", label: t("经营批次") }]} onChange={kind => change({ kind })} /></ListFilterItem>
          <ListFilterItem width="search"><Input allowClear aria-label={t("对象编号")} placeholder={t("对象编号")} value={targetId} maxLength={191}
            onChange={event => setTargetId(event.target.value)} onPressEnter={search} /></ListFilterItem>
          {canReadOrigin && <ListFilterItem width="search" active={!!filters.claimId}>
            <Input allowClear aria-label={t("原接收份额编号")} placeholder={t("原接收份额编号")} value={claimId} maxLength={36}
              onChange={event => setClaimId(event.target.value)} onPressEnter={search} />
          </ListFilterItem>}
          <ListFilterItem kind="action"><Button onClick={search}>{t("查询")}</Button></ListFilterItem>
          <ListFilterItem><Select allowClear aria-label={t("退出方式")} placeholder={t("退出方式")} value={filters.type}
            options={ASSET_EXIT_TYPES.map(value => ({ value, label: t(exitTypes[value]) }))} onChange={type => change({ type })} /></ListFilterItem>
          <ListFilterItem><Select allowClear aria-label={t("状态")} placeholder={t("全部状态")} value={filters.status}
            options={ASSET_EXIT_STATUSES.map(value => ({ value, label: t(exitStates[value]) }))} onChange={status => change({ status })} /></ListFilterItem>
          {canReadCash() && <ListFilterItem><Select allowClear aria-label={t("收款状态")} placeholder={t("收款状态")} value={filters.fundStatus}
            options={ASSET_EXIT_FUND_STATUSES.map(value => ({ value, label: t(funding[value]) }))} onChange={fundStatus => change({ fundStatus })} /></ListFilterItem>}
          {locations.length > 0 && <ListFilterItem><Select allowClear aria-label={t("地点")} placeholder={t("全部地点")} value={filters.locationId}
            options={locations} onChange={locationId => change({ locationId })} /></ListFilterItem>}
          <ListFilterItem kind="action"><Button onClick={() => { setClaimId(""); setTargetId(""); setParams({}); }}>{t("清空筛选")}</Button></ListFilterItem>
        </ListFilterBar>
        {mayPropose && <QueryState loading={subject.isPending || subject.isFetching} error={subject.error} onRetry={() => subject.refetch({ throwOnError: true })}>
          {source && <ListSection title={t("当前经营档案")} extra={control({ action: "propose", source })}><ExitSource source={source} /></ListSection>}
        </QueryState>}
        <QueryState loading={list.isPending || list.isFetching} error={list.error} onRetry={refresh}>
          <Table<AssetExitRecord> rowKey="id" dataSource={data?.rows} pagination={false} scroll={{ x: "max-content" }} onRefresh={refresh} toolbarAction={toggle}
            compactRow={compact ? row => <RecordFacts items={[
              { key: "target", label: t("经营对象"), value: row.source.label + " · " + row.fields.target.id, wide: true },
              { key: "type", label: t("退出方式"), value: t(exitTypes[row.fields.type]) },
              { key: "status", label: t("状态"), value: <ExitStatus value={row.status} /> },
              { key: "place", label: t("地点"), value: place(row.fields.target.locationId) },
              { key: "destination", label: t("处置地点"), value: destination(row) },
              { key: "requested", label: t("退出数量"), value: row.fields.quantity + " " + row.source.unit },
              { key: "handed", label: t("实际交接数量"), value: row.disposition && row.disposition.quantity + " " + row.source.unit },
              ...(canReadCash() && row.funds ? [
                { key: "payment", label: t("收款状态"), value: t(funding[row.funds.status]), wide: true },
                { key: "net", label: t("净回款"), value: <OrderMoney value={row.funds.netReceived} currency={row.funds.currency} /> },
                { key: "outstanding", label: t("待收金额"), value: <OrderMoney value={row.funds.outstanding} currency={row.funds.currency} /> }
              ] : []),
              { key: "id", label: t("退出单号"), value: row.id, wide: true }, { key: "recorded", label: t("登记时间"), value: updatedAt(row) },
              { key: "open", label: t("操作"), value: <Button onClick={() => navigate(row.id)}>{t("查看详情")}</Button> }
            ]} /> : undefined} columns={[
            { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.source.label} secondary={row.fields.target.id} /> },
            { title: t("退出方式"), render: (_, row) => t(exitTypes[row.fields.type]) }, { title: t("退出数量"), render: (_, row) => row.fields.quantity + " " + row.source.unit },
            { title: t("地点"), render: (_, row) => place(row.fields.target.locationId) },
            { title: t("处置地点"), render: (_, row) => destination(row) },
            { title: t("实际交接数量"), render: (_, row) => row.disposition ? row.disposition.quantity + " " + row.source.unit : "—" },
            ...(canReadCash() ? [
              { title: t("收款状态"), render: (_: unknown, row: AssetExitRecord) => row.funds ? t(funding[row.funds.status]) : "—" },
              { title: t("净回款"), render: (_: unknown, row: AssetExitRecord) => row.funds ? <OrderMoney value={row.funds.netReceived} currency={row.funds.currency} /> : "—" },
              { title: t("待收金额"), render: (_: unknown, row: AssetExitRecord) => row.funds ? <OrderMoney value={row.funds.outstanding} currency={row.funds.currency} /> : "—" }
            ] : []),
            { title: t("状态"), render: (_, row) => <ExitStatus value={row.status} /> }, { title: t("退出单号"), dataIndex: "id" },
            { title: t("登记时间"), render: (_, row) => updatedAt(row) },
            { title: t("操作"), render: (_, row) => <Button onClick={() => navigate(row.id)}>{t("查看详情")}</Button> }
          ]} />
          <Button disabled={!filters.after} onClick={() => change({ after: undefined })}>{t("首页")}</Button>
          <Button disabled={!data?.nextAfter} onClick={() => change({ after: data?.nextAfter ?? undefined })}>{t("下一页")}</Button>
        </QueryState>
      </>}
      {editing && (checkEdit(editing) ? <AssetExitEditor edit={editing} places={locations} disabled={blocked} submit={submit}
        recover={ownPending && !busy && !original.blocked ? recover : undefined} onClose={() => setEditing(undefined)} />
        : <Alert type="warning" title={t("退出单已变化，请重新核对")} action={<Button onClick={() => setEditing(undefined)}>{t("放弃本次编辑")}</Button>} />)}
    </RecordDetailStack>
  </CorePage>;
}
