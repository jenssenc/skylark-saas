/** 合作协议按当前经营空间、地点和主体读取，原件、预览、操作收据各自核对。 */
import dayjs from "dayjs";
import { useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { resolveCorePageLocation, type CorePageDescriptor } from "@rental-os/core-contracts";
import { CorePage, QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableText, DatePicker, Input, ListFilterBar, ListFilterItem, ListSection,
  RecordDetailStack, RecordFacts, Select, Table, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import { PARTNER_STATUSES, partnerListQuery, type PartnerAgreement, type PartnerAgreementSummary } from "@rental-os/rental-core";
import { rentalOrderSessionIdentity, rentalRecordRead } from "../orders/page-context";
import { AgreementVersions, PartnerAssets, type RecordProps } from "./PartnerRecords";
import { PartnerEditor, type PartnerEdit } from "./PartnerEditor";
import { PartnerPayments, PartnerStatements } from "./PartnerSettlement";
import { canReadPositions, PartnerPositions } from "./PartnerPositions";
import { choice, partnerTime, type PartnerDirectory } from "./PartnerTerms";
import { partnerActions, partnerStatuses } from "./partner-messages";
import { isAgreementId, usePartnerOperation, type PartnerContext, type PartnerReceiptResult, type PartnerWork } from "./usePartnerOperation";

const permissions = [{ resource: "partner", action: "view" }, { resource: "station", action: "view" }];
export const PARTNER_PAGES = {
  list: { id: "partner-agreements", path: "/partner-agreements", permissions,
    title: { default: "合作供给", translations: { "en-US": "Partner supply" } },
    menu: { group: { default: "商品与资产", translations: { "en-US": "Items & assets" } }, order: 34 } },
  detail: { id: "partner-agreement", path: "/partner-agreements/:agreementId", permissions, parent: "partner-agreements",
    title: { default: "合作协议详情", translations: { "en-US": "Partner agreement details" } } }
} satisfies Record<string, CorePageDescriptor>;
const queryOptions = { ...rentalRecordRead, refetchOnReconnect: false, refetchOnWindowFocus: false, meta: { liveRefresh: false } };
const filters = ["operatorId", "locationId", "itemGroupId", "expiresBy", "status", "after"] as const;
function Agreements({ work, directory, open }: { work: PartnerWork; directory: PartnerDirectory; open(id: string): void }) {
  const { t, locale } = useLocale(), { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams();
  const filter = partnerListQuery.safeParse(Object.fromEntries(filters.filter(key => params.has(key)).map(key => [key, params.get(key)])));
  const current = filter.success ? filter.data : undefined;
  const query = useQuery({ ...queryOptions, enabled: !!current, queryKey: ["rental-core", "partner-list", work.context.catalog.scopeKey, current],
    queryFn: () => work.protect(async () => {
      if (!current) throw new Error(t("请核对筛选条件"));
      const data = await work.api.list(current);
      if (data.rows.some(row => !isAgreementId(row.id) || !PARTNER_STATUSES.includes(row.status) || current.locationId && current.locationId !== row.locationId
        || current.operatorId && current.operatorId !== row.operatorId || current.itemGroupId && current.itemGroupId !== row.itemGroupId
        || current.status && current.status !== row.status || current.expiresBy && Date.parse(row.endAt) > Date.parse(current.expiresBy))
        || new Set(data.rows.map(row => row.id)).size !== data.rows.length || data.nextAfter && (data.nextAfter === current.after || !isAgreementId(data.nextAfter)))
        throw new Error(t("合作原件读取失败"));
      return data;
    }) });
  const batch = current && query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData ? query.data : undefined;
  const change = (key: string, value?: string) => {
    work.check();
    const next = new URLSearchParams(params);
    if (key !== "keyword") next.delete("after");
    if (value) next.set(key, value); else next.delete(key);
    setParams(next, { replace: key === "keyword" });
  };
  const keyword = params.get("keyword") ?? "";
  const rows = batch?.rows.filter(row => [row.ownerName, row.agreementNo, row.id, row.partnerName, row.operatorId].join(" ")
    .toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase())) ?? [];
  const choices = (key: "operatorId" | "locationId" | "itemGroupId", label: string, options: ReturnType<typeof choice>[]) =>
    <ListFilterItem label={t(label)}><Select allowClear showSearch optionFilterProp="label" value={current?.[key]} options={options} onChange={value => change(key, value)} /></ListFilterItem>;
  const site = (row: PartnerAgreementSummary) => directory.sites.find(item => item.id === row.locationId);
  const title = (row: PartnerAgreementSummary) => <Button type="link" onClick={() => open(row.id)}>{row.agreementNo}</Button>;
  const end = (row: PartnerAgreementSummary) => partnerTime(row.endAt, site(row)?.timezone, locale);
  const label = (id: string, items?: PartnerDirectory["sites"] | PartnerDirectory["models"]) => {
    const item = items?.find(row => row.id === id);
    return item ? item.name + " · " + item.code : id;
  };
  const supply = (row: PartnerAgreementSummary) => [t("计划数量") + " " + row.plannedQuantity, t("累计接收") + " " + row.receivedQuantity,
    t("已签收退回") + " " + row.returnedQuantity].join(" · ");
  return <RecordDetailStack>
    <ListFilterBar>
      {choices("operatorId", "合作主体", directory.operators.filter(row => row.type === "partner").map(choice))}
      {choices("locationId", "接收地点", directory.sites.map(choice))}
      {directory.models && choices("itemGroupId", "型号", directory.models.map(choice))}
      <ListFilterItem label={t("状态")}><Select allowClear value={current?.status} onChange={value => change("status", value)}
        options={PARTNER_STATUSES.map(value => ({ value, label: t(partnerStatuses[value]) }))} /></ListFilterItem>
      <ListFilterItem width="date" label={t("协议截止不晚于")}><DatePicker showTime needConfirm showNow={false}
        value={current?.expiresBy ? dayjs(current.expiresBy) : null} onChange={date => change("expiresBy", date?.toISOString())} /></ListFilterItem>
      <ListFilterItem width="search"><Input value={keyword} aria-label={t("在本批查找协议、主体或所有权人")} placeholder={t("在本批查找协议、主体或所有权人")}
        allowClear onChange={event => change("keyword", event.target.value)} /></ListFilterItem>
      <Button onClick={() => setParams({})}>{t("重置")}</Button>
      {current && <ActionButton variant="secondary" label={t("刷新")} pending={query.isFetching} onAction={() => query.refetch({ throwOnError: true })} />}
    </ListFilterBar>
    {!current ? <Alert type="warning" title={t("请核对筛选条件")} /> : <ListSection title={t("合作协议目录")} extra={toggle}>
      {query.isError && <Alert type="error" title={t("合作原件读取失败")} />}
      <Table rowKey="id" dataSource={rows} pagination={false} scroll={{ x: "max-content" }} loading={query.isFetching}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "agreement", label: t("合作协议号"), value: title(row), wide: true },
          { key: "partner", label: t("合作主体"), value: row.partnerName }, { key: "owner", label: t("所有权人"), value: row.ownerName },
          { key: "site", label: t("接收地点"), value: label(row.locationId, directory.sites) }, { key: "model", label: t("型号"), value: label(row.itemGroupId, directory.models) },
          { key: "state", label: t("状态"), value: t(partnerStatuses[row.status]) }, { key: "end", label: t("经营授权截止"), value: end(row) },
          ...(row.recalledAt ? [{ key: "recall", label: t("召回生效时点"), value: row.recalledAt }] : []),
          { key: "supply", label: t("供给与交回"), value: supply(row), wide: true }
        ]} /> : undefined} columns={[
          { title: t("合作协议号"), render: (_, row) => <DataTableText primary={title(row)} secondary={t(partnerStatuses[row.status])} /> },
          { title: t("合作主体"), render: (_, row) => <DataTableText primary={row.partnerName} secondary={t("所有权人") + " · " + row.ownerName} /> },
          { title: t("接收地点"), render: (_, row) => <DataTableText primary={label(row.locationId, directory.sites)} secondary={label(row.itemGroupId, directory.models)} /> },
          { title: t("经营授权截止"), render: (_, row) => <DataTableText primary={end(row)} secondary={row.recalledAt && t("召回生效时点") + " · " + row.recalledAt} /> },
          { title: t("供给与交回"), render: (_, row) => supply(row) }
        ]} />
      {current.after && <Button onClick={() => change("after")}>{t("回到首批")}</Button>}
      {batch?.nextAfter && <Button onClick={() => change("after", batch.nextAfter!)}>{t("读取下一批")}</Button>}
    </ListSection>}
  </RecordDetailStack>;
}
function Detail(props: RecordProps) {
  const { agreement, work } = props;
  const [params, setParams] = useSearchParams();
  const { t } = useLocale();
  const settlement = work.seeSettlement() && !!agreement.settlements;
  const items = [{ key: "terms", label: t("协议与版本") }, { key: "assets", label: t("合作实物") }, { key: "receipts", label: t("接收与退回") },
    ...(settlement ? [{ key: "bills", label: t("结算与差额") }, { key: "disputes", label: t("行争议") }] : []),
    ...(settlement || work.seeAccount() && agreement.accounts ? [{ key: "payments", label: t("付款与账户") }] : [])];
  const tab = items.find(item => item.key === params.get("tab"))?.key ?? "terms";
  const change = (key: string, value: string) => {
    work.check();
    const next = new URLSearchParams(params);
    if (value) next.set(key, value); else next.delete(key);
    setParams(next);
  };
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "party", label: t("合作主体"), value: agreement.partnerName }, { key: "owner", label: t("所有权人"), value: agreement.ownerName },
      { key: "status", label: t("状态"), value: t(partnerStatuses[agreement.status]) }, { key: "revision", label: t("原协议修订"), value: agreement.revision },
      { key: "end", label: t("经营授权截止"), value: agreement.endAt },
      ...(agreement.activatedAt ? [{ key: "activated", label: t("生效时间"), value: agreement.activatedAt }] : []),
      ...(agreement.terminatedAt ? [{ key: "terminated", label: t("终止生效时间"), value: agreement.terminatedAt }] : []),
      ...(agreement.recalledAt ? [{ key: "recall", label: t("整份协议召回生效"), value: agreement.recalledAt }] : [])
    ]} />
    <Tabs activeKey={tab} onChange={value => change("tab", value)} items={items} />
    {tab === "terms" && <AgreementVersions {...props} />}
    {(tab === "assets" || tab === "receipts") && <PartnerAssets {...props} receiving={tab === "receipts"}
      receiptId={params.get("receiptId")} showAll={() => change("receiptId", "")} />}
    {(tab === "bills" || tab === "disputes") && <PartnerStatements {...props} disputes={tab === "disputes"} month={params.get("month") ?? ""}
      onMonth={month => change("month", month)} />}
    {tab === "payments" && <PartnerPayments {...props} />}
  </RecordDetailStack>;
}
export function PartnerPage(context: PartnerContext) {
  const { agreementId } = useParams<{ agreementId: string }>();
  const { orders, catalog } = context;
  const scope = rentalOrderSessionIdentity(orders.session, orders.runtime.currentSessionEpoch());
  return <Workspace context={context} id={agreementId} key={JSON.stringify([scope, catalog.scopeKey, agreementId])} />;
}
function Workspace({ context, id }: { context: PartnerContext; id?: string }) {
  const host = useCorePageHost(), { t } = useLocale();
  const [params] = useSearchParams();
  const work = usePartnerOperation(context);
  const [editing, setEditing] = useState<{ edit: PartnerEdit; original?: PartnerAgreement }>();
  const [receipt, setReceipt] = useState<PartnerReceiptResult>();
  const scope = context.catalog.scopeKey, enabled = work.allowed();
  const catalog = work.has("rental-core:catalog:view") || work.has("rental-core:catalog:manage");
  const directoryQuery = useQuery({ ...queryOptions, enabled, queryKey: ["rental-core", "partner-directory", scope, catalog],
    queryFn: () => work.protect(async () => {
      const [operators, sites, models] = await Promise.all([context.locations.api.operators(), context.catalog.api.locations(),
        catalog ? context.catalog.api.itemGroups() : undefined]);
      return { operators, sites, models };
    }) });
  const detail = useQuery({ ...queryOptions, enabled: enabled && isAgreementId(id), queryKey: ["rental-core", "partner-detail", scope, id],
    queryFn: () => work.protect(async () => {
      const agreement = await work.api.detail(id!);
      if (!PARTNER_STATUSES.includes(agreement.status) || agreement.terms.operatorId !== agreement.operatorId
        || agreement.terms.agreementNo !== agreement.agreementNo || agreement.terms.locationId !== agreement.locationId
        || agreement.terms.itemGroupId !== agreement.itemGroupId || agreement.accounts && !work.seeAccount()
        || agreement.settlements && !work.seeSettlement() || new Set(agreement.receipts.map(row => row.id)).size !== agreement.receipts.length)
        throw new Error(t("合作原件读取失败"));
      return agreement;
    }) });
  const directory = directoryQuery.isSuccess && directoryQuery.fetchStatus === "idle" && !directoryQuery.isPlaceholderData ? directoryQuery.data : undefined;
  const value = id && detail.isSuccess && detail.fetchStatus === "idle" && !detail.isPlaceholderData ? detail.data : undefined;
  const current = useRef(value);
  current.current = value;
  const go = (agreementId?: string, receiptId?: string) => {
    work.check();
    const page = agreementId ? PARTNER_PAGES.detail : PARTNER_PAGES.list;
    if (!host.canAccess("rental", page.permissions)) return;
    const path = resolveCorePageLocation(host.pages, { coreId: "rental", pageId: page.id, params: agreementId ? { agreementId } : {} });
    const next = new URLSearchParams(params);
    next.delete("tab"); next.delete("month"); next.delete("receiptId");
    if (agreementId && receiptId) next.set("receiptId", receiptId);
    if (agreementId && next.get("view") === "assets") next.set("tab", "assets");
    host.navigate(path + (next.size ? "?" + next : ""));
  };
  const edit = (action: PartnerEdit) => {
    work.check();
    if (work.disabled || !work.allowed(action.action) || value !== current.current || id && !value || !directory || editing) return;
    setEditing({ edit: action, original: value });
  };
  const complete = async (result: PartnerReceiptResult) => {
    work.check(); setEditing(undefined); setReceipt(result);
    if (result.id === id) await detail.refetch();
  };
  const redirect = receipt && receipt.id !== id ? receipt.id : undefined;
  useEffect(() => { if (redirect && enabled) go(redirect); }, [redirect, enabled]);
  if (!enabled) return <CorePage title={t("合作供给")}><Alert type="warning" title={t("合作协议读取受限")} /></CorePage>;
  const actions = id ? [
    { id: "back", kind: "open" as const, slot: "navigation" as const, label: { default: t("合作协议目录") }, open: () => go() },
    ...(isAgreementId(id) ? [{ id: "refresh", kind: "command" as const, slot: "tools" as const, intent: "refresh" as const,
      label: { default: t("刷新") }, disabled: !!editing || work.busy, pending: detail.isFetching, execute: async () => { await detail.refetch({ throwOnError: true }); } }] : [])
  ] : work.allowed("draft") ? [{ id: "new", kind: "open" as const, label: { default: t("登记合作协议") },
    disabled: work.disabled || !directory, open: () => edit({ action: "draft" }) }] : [];
  return <CorePage title={t(id ? "合作协议详情" : "合作供给")} summary={value?.agreementNo} actions={actions}>
    <RecordDetailStack>
      {work.pending && <Alert type="warning" title={t("原操作待核，先核对原收据。")}
        description={[t(partnerActions[work.pending.action]), work.pending.id, work.pending.operationId].join(" · ")}
        action={<ActionButton label={t("核对原操作")} variant="secondary" pending={work.busy} disabled={!!editing}
          onAction={async () => { await complete(await work.run()); }} />} />}
      {work.blocked && <Alert type="warning" title={t("无法可靠保存原操作")} />}
      {receipt && <Alert type="success" title={t("已核实原操作")} description={[t(partnerActions[receipt.action]), receipt.operationId, receipt.eventId, t("修订"), receipt.revision].join(" · ")} />}
      <QueryState loading={directoryQuery.isPending || directoryQuery.isFetching} error={directoryQuery.error} onRetry={() => directoryQuery.refetch({ throwOnError: true })}>
        {directory && (id ? !isAgreementId(id) ? <Alert type="warning" title={t("不在当前协议范围")} /> :
          <QueryState loading={detail.isPending || detail.isFetching} error={detail.error} onRetry={() => detail.refetch({ throwOnError: true })}>
            {value && <Detail agreement={value} work={work} edit={edit} />}
          </QueryState> : <Directory directory={directory} work={work} open={go} />)}
      </QueryState>
      {editing && directory && value === editing.original && <PartnerEditor edit={editing.edit} view={editing.original} directory={directory}
        work={work} onClose={() => setEditing(undefined)} complete={complete} />}
    </RecordDetailStack>
  </CorePage>;
}

function Directory(props: { work: PartnerWork; directory: PartnerDirectory; open(id: string, receiptId?: string): void }) {
  const { t } = useLocale(), [params, setParams] = useSearchParams();
  const assets = params.get("view") === "assets";
  const visible = canReadPositions(props.work);
  if (!visible && !assets) return <Agreements {...props} />;
  return <RecordDetailStack>
    <Tabs activeKey={assets ? "assets" : "terms"} items={[{ key: "terms", label: t("合作协议目录") },
      { key: "assets", label: t("合作实物"), disabled: !visible }]} onChange={key => {
      props.work.check();
      // 接收地点和实际保管地点不同，两个目录的状态、截止时间及游标也不能互用。
      const next = new URLSearchParams();
      if (key === "assets") next.set("view", key);
      for (const name of ["operatorId", "itemGroupId"]) if (params.get(name)) next.set(name, params.get(name)!);
      setParams(next);
    }} />
    {!assets ? <Agreements {...props} /> : visible ? <PartnerPositions {...props} />
      : <Alert type="warning" title={t("缺少取得凭证和实物读取权限")} />}
  </RecordDetailStack>;
}
