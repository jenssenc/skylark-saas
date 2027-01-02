/** 只核对选中的原接收份额。交接与已退资金依各自的原件、授权和服务端修订办理。 */
import { useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts,
  Select, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { AssetAcquisition, PurchaseHandover, PurchaseRefund, PurchaseReturnClaim, PurchaseReturnEntry } from "@rental-os/rental-core";
import { businessDateKey, isValidTimeZone } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, assetPeriodLocation } from "./pages";
import { PurchaseReturnEditor, type PurchaseEdit } from "./PurchaseReturnEditor";
import { returnActions, type usePurchaseReturnOperation } from "./PurchaseReturnOperation";

type Work = ReturnType<typeof usePurchaseReturnOperation>;
type HandoverRow = { item: PurchaseHandover; quantity: number; entry?: PurchaseReturnEntry; option?: PurchaseReturnClaim["handovers"]["options"][number] };
type RefundRow = { item: PurchaseRefund; entry?: PurchaseReturnEntry & { returnId: string | null } };

export function PurchaseReturnPanel({ context, record, initialId, work }: {
  context: RentalCatalogPageContext; record: AssetAcquisition; initialId?: string; work: Work;
}) {
  const { t } = useLocale();
  const [params, setParams] = useSearchParams();
  const links = record.links.filter(link => link.status === "active");
  const [selected, select] = useState(initialId ?? (links.length === 1 ? links[0].id : undefined));
  const link = links.find(row => row.id === selected);
  const line = record.fields.lines.find(row => row.id === link?.lineId);
  const eligible = !!link && !!line?.unit && line.amount !== null;
  const read = useQuery({ queryKey: [...work.queryKey, "claim", record.id, record.revision, selected],
    enabled: work.read() && !work.denied && eligible, retry: false, gcTime: 0, refetchOnMount: "always",
    refetchOnWindowFocus: false, refetchOnReconnect: false, meta: { liveRefresh: false },
    queryFn: async ({ signal }) => {
      work.check();
      if (!link || !line || !eligible) throw new Error(t("采购退回原件已变化，请重新核对"));
      const result = await work.protect(() => context.api.purchaseReturns({ claimId: link.id }, { signal }));
      const claim = result.claims[0];
      if (signal.aborted || !isValidTimeZone(result.timeZone) || result.claims.length !== 1 || !claim
        || claim.acquisitionId !== record.id || claim.acquisitionRevision !== record.revision || claim.supplierName !== record.fields.supplierName
        || claim.lineId !== line.id || claim.itemGroupId !== line.itemGroupId || claim.locationId !== line.locationId
        || claim.lineQuantity !== line.quantity || claim.unit !== line.unit || claim.claimId !== link.id || claim.claimQuantity !== link.quantity
        || claim.receiptId !== link.source.id || claim.receiptType !== link.source.type
        || claim.refunds && claim.refunds.currency !== record.fields.currency
        || [...claim.handovers.entries, ...(claim.refunds?.entries ?? [])].some(row => row.claimId !== claim.claimId
          || row.acquisitionId !== record.id || row.receiptId !== claim.receiptId || row.lineId !== claim.lineId))
        throw new Error(t("采购退回原件已变化，请重新核对"));
      return { claim, timeZone: result.timeZone };
    } });
  if (!work.read() || work.denied) return null;
  const data = eligible && read.isSuccess && read.fetchStatus === "idle" && !read.isPlaceholderData ? read.data : undefined;
  const refresh = async () => { work.check(); await read.refetch({ throwOnError: true }); };
  return <RecordDetailStack>
    <ListSection title={t("原接收份额")} extra={eligible && <ActionButton label={t("刷新")} pending={read.isFetching} disabled={work.busy} onAction={refresh} />}>
      {links.length > 0 ? <Select aria-label={t("原接收份额")} placeholder={t("选择原接收份额")} value={link?.id} disabled={work.busy}
        options={links.map(row => {
          const source = record.linesContext.find(value => value.lineId === row.lineId);
          return { value: row.id, label: [source?.itemGroupName, source?.locationName, row.source.assetNo ?? row.source.label,
            t("关联数量") + " " + row.quantity, row.id].filter(Boolean).join(" · ") };
        })} onChange={value => {
          work.check();
          if (work.busy || value === selected) return;
          select(value);
          if (params.has("returnClaimId")) {
            const next = new URLSearchParams(params);
            next.set("returnClaimId", value);
            next.delete("returnEntryId");
            next.delete("refundEntryId");
            setParams(next, { replace: true });
          }
        }} /> : <p>{t("请先关联原接收")}</p>}
      {selected && !link && <Alert type="warning" title={t("采购退回原件已变化，请重新核对")} />}
      {link && !eligible && <Alert type="warning" title={t("请先核对取得行的计量单位和金额")} />}
    </ListSection>
    {eligible && <QueryState loading={read.isPending || read.isFetching} error={read.error} onRetry={refresh}>
      {data && <ReturnDetails key={data.claim.claimId} work={work} {...data} />}
    </QueryState>}
  </RecordDetailStack>;
}

function ReturnDetails({ claim, timeZone, work }: { claim: PurchaseReturnClaim; timeZone: string; work: Work }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { handovers } = claim;
  const refunds = work.readRefunds() ? claim.refunds : null;
  const { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams();
  const focus = params.get("returnEntryId"), refundFocus = params.get("refundEntryId");
  const invalidFocus = (focus !== null || refundFocus !== null) && (params.getAll("returnClaimId").length !== 1
    || params.get("returnClaimId") !== claim.claimId || focus !== null && refundFocus !== null
    || params.getAll("returnEntryId").length > 1 || params.getAll("refundEntryId").length > 1);
  const clearFocus = () => {
    work.check();
    const next = new URLSearchParams(params);
    next.delete("returnEntryId");
    next.delete("refundEntryId");
    setParams(next, { replace: true });
  };
  const [edit, setEdit] = useState<PurchaseEdit>();
  const active = edit?.claim === claim && work.write(claim, edit.action) ? edit : undefined;
  const live = useRef({ claim, edit: active });
  live.current = { claim, edit: active };
  useLayoutEffect(() => {
    if (edit && !active) setEdit(undefined);
  }, [active, edit]);
  useLayoutEffect(() => () => { live.current.edit = undefined; }, []);
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium", timeZone });
  const at = (value: string) => time.format(new Date(value));
  const link = (target: CorePageLocation, title: string, params?: Record<string, string>) => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    if (!page || !host.canAccess(target.coreId, page.definition.permissions)) return title;
    return <Button type="link" onClick={() => {
      work.check();
      if (live.current.claim === claim && host.canAccess(target.coreId, page.definition.permissions))
        host.navigate(resolveCorePageLocation(host.pages, target) + (params ? "?" + new URLSearchParams(params) : ""));
    }}>{title}</Button>;
  };
  const period = (refund: PurchaseRefund, original: boolean) => {
    const id = original ? refund.originalId : refund.refundId;
    const target = assetPeriodLocation(refund.kind, original ? refund.originalTargetId : refund.targetId);
    return link(target, original ? refund.originalReference : refund.reference, { type: refund.kind, tab: "payments", entry: id,
      month: businessDateKey(original ? refund.paidAt : refund.occurredAt, timeZone).slice(0, 7) });
  };
  const exitLink = (item: PurchaseHandover, entry?: PurchaseReturnEntry) => link(assetExitLocation(item.exitId),
    compact ? t("查看详情") : item.exitId, { claimId: claim.claimId, ...(entry && { returnEntryId: entry.id }) });
  const relatedReturn = ({ item, entry }: RefundRow) => {
    if (!entry) return "—";
    if (entry.returnId === null) return t("仅退款");
    const original = handovers.entries.find(row => row.id === entry.returnId
      && row.handover.kind === item.kind && row.handover.targetId === item.targetId);
    return original ? link(assetExitLocation(original.handover.exitId), original.id,
      { claimId: claim.claimId, returnEntryId: original.id }) : t("当前无法核对这笔实物退回");
  };
  const evidence = (row: PurchaseReturnEntry) => <RecordFacts items={[
    { key: "id", label: t("关联编号"), value: row.id }, { key: "revision", label: t("关联修订"), value: row.revision },
    { key: "acquisition", label: t("原凭证修订"), value: row.acquisitionRevision }, { key: "operator", label: t("经办人"), value: row.recordedBy },
    { key: "time", label: t("实际登记时间"), value: at(row.recordedAt) }, { key: "key", label: t("原操作号"), value: row.operationId },
    { key: "proof", label: t("核对依据"), value: row.evidenceReference }, { key: "reason", label: t("办理原因"), value: row.reason }
  ]} />;
  const handoverFacts = ({ item, entry }: HandoverRow) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "physical", label: t("交接原件"), value: item.physicalId }, { key: "revision", label: t("原交接修订"), value: item.exitRevision },
      { key: "approval", label: t("批准修订"), value: item.approvalRevision }, { key: "location", label: t("地点"), value: item.locationId },
      { key: "destination", label: t("处置地点"), value: item.targetLocationId ?? "—" }
    ]} />
    {entry && evidence(entry)}
  </RecordDetailStack>;
  const refundFacts = ({ item, entry }: RefundRow) => <RecordDetailStack>
    <RecordFacts items={[
      { key: "target", label: t("经营对象"), value: item.targetId }, { key: "original", label: t("原付款对象"), value: item.originalTargetId },
      { key: "amount", label: t("原行全额"), value: <OrderMoney value={item.originalAmount} currency={item.currency} /> },
      { key: "paid", label: t("实付时间"), value: at(item.paidAt) }, { key: "at", label: t("登记时间"), value: at(item.recordedAt) },
      { key: "cost", label: t("已确认成本修订"), value: item.costRevision },
      { key: "class", label: t("分类"), value: t(item.classification === "capital" ? "资本化成本" : "日常费用") },
      { key: "originalRevision", label: t("原付款修订"), value: item.originalRevision },
      { key: "refundRevision", label: t("原退款修订"), value: item.refundRevision }
    ]} />
    {entry && evidence(entry)}
  </RecordDetailStack>;
  const action = (next: PurchaseEdit) => work.write(claim, next.action)
    ? <Button disabled={work.blocked} onClick={() => {
      work.check();
      if (live.current.claim === claim && !live.current.edit && work.write(claim, next.action)) setEdit(next);
    }}>{t(returnActions[next.action])}</Button>
    : <DataTableStatus tone="neutral" variant="soft">{t("未关联")}</DataTableStatus>;
  const linked = <DataTableStatus tone="success" variant="soft">{t("已关联")}</DataTableStatus>;
  const physical: HandoverRow[] = [
    ...handovers.options.map(item => ({ item, option: item, quantity: item.availableQuantity })),
    ...handovers.entries.map(entry => ({ item: entry.handover, quantity: entry.quantity, entry }))
  ];
  const visible = focus === null ? physical : physical.filter(row => row.entry?.id === focus);
  const located = !invalidFocus && visible.length === 1 && params.getAll("returnEntryId").length === 1;
  const cash: RefundRow[] = refunds ? [
    ...refunds.options.map(item => ({ item })), ...refunds.entries.map(entry => ({ item: entry.refund, entry }))
  ] : [];
  const visibleCash = refundFocus === null ? cash : cash.filter(row => row.entry?.id === refundFocus);
  const locatedRefund = !invalidFocus && visibleCash.length === 1 && params.getAll("refundEntryId").length === 1;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "line", label: t("凭证行"), value: claim.lineId }, { key: "receipt", label: t("原来源标识"), value: claim.receiptId },
      { key: "quantity", label: t("凭证数量"), value: claim.lineQuantity + " " + claim.unit },
      { key: "received", label: t("本行已关联接收"), value: claim.receivedQuantity + " " + claim.unit },
      { key: "share", label: t("原接收份额"), value: claim.claimQuantity + " " + claim.unit },
      { key: "returned", label: t("已关联退回数量"), value: claim.returnedQuantity + " " + claim.unit },
      { key: "left", label: t("份额内剩余数量"), value: claim.remainingQuantity + " " + claim.unit },
      { key: "zone", label: t("营业时区"), value: timeZone }
    ]} />
    <ListSection title={t("采购实物退回")} extra={toggle}>
      <p>{t("按供应方和原交接凭据核对，每笔可关联数量以原接收和拆并份额为限。")}</p>
      {focus !== null && <Alert type={located ? "info" : "warning"} description={located ? focus : undefined}
        title={t(located ? "已定位本次退回，汇总仍按原范围显示" : "当前无法核对这笔实物退回")}
        action={<Button disabled={work.busy} onClick={clearFocus}>{t("清除退回定位")}</Button>} />}
      <Table<HandoverRow> key={focus ?? "all"} rowKey={({ item, entry }) => entry?.id ?? JSON.stringify(["option", item.exitId, item.exitRevision, item.rootId])}
        dataSource={!invalidFocus && (focus === null || located) ? visible : []} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
        compactRow={compact ? ({ item, quantity, entry, option }) => <RecordDetailStack>
          <RecordFacts items={[
            { key: "exit", label: t("退出单"), value: <>{item.exitId} {exitLink(item, entry)}</>, wide: true },
            { key: "target", label: t("经营对象"), value: item.targetId, wide: true },
            ...(item.rootId ? [{ key: "root", label: t("根份额编号"), value: item.rootId, wide: true }] : []),
            { key: "time", label: t("实际交接时间"), value: at(item.handedOverAt) },
            { key: "recipient", label: t("接收方"), value: item.recipient },
            { key: "quantity", label: t("实际交接数量"), value: item.disposedQuantity + " " + claim.unit },
            { key: "returned", label: t(entry ? "已关联退回数量" : "本次最多可关联"), value: quantity + " " + claim.unit },
            ...(entry ? [{ key: "entry", label: t("关联编号"), value: entry.id + " · " + at(entry.recordedAt), wide: true }] : []),
            { key: "action", label: t("操作"), value: option ? action({ claim, action: "handover", item: option }) : linked }
          ]} />
          <RecordDisclosure title={t("交接原件")}>{handoverFacts({ item, quantity, entry, option })}</RecordDisclosure>
        </RecordDetailStack> : undefined} columns={[
          { title: t("退出单"), render: (_, { item, entry }) => <DataTableText primary={exitLink(item, entry)} secondary={item.recipient} /> },
          { title: t("经营对象"), render: (_, { item }) => <DataTableText primary={item.targetId} secondary={item.rootId ?? t("单件资产")} /> },
          { title: t("实际交接时间"), render: (_, { item }) => at(item.handedOverAt) },
          { title: t("实际交接数量"), render: (_, { item }) => item.disposedQuantity + " " + claim.unit },
          { title: t("退回数量"), render: (_, row) => <DataTableText primary={row.quantity + " " + claim.unit} secondary={t(row.entry ? "已关联" : "本次最多可关联")} /> },
          { title: t("关联编号"), render: (_, { entry }) => entry ? <DataTableText primary={entry.id}
            secondary={t("关联修订") + " " + entry.revision + " · " + at(entry.recordedAt)} /> : "—" },
          { title: t("操作"), render: (_, row) => row.option ? action({ claim, action: "handover", item: row.option }) : linked }
        ]} expandable={compact ? undefined : { expandedRowRender: handoverFacts }} />
    </ListSection>
    {refundFocus !== null && <Alert type={locatedRefund ? "info" : "warning"} description={locatedRefund ? refundFocus : undefined}
      title={t(locatedRefund ? "已定位本次退款关联，汇总仍按原范围显示" : "当前无法核对这笔退款关联")}
      action={<Button disabled={work.busy} onClick={clearFocus}>{t("清除退款定位")}</Button>} />}
    {refunds && <ListSection title={t("采购退款")}>
      <p>{t("已关联退款金额")} · <OrderMoney value={refunds.linkedAmount} currency={refunds.currency} /></p>
      <Table<RefundRow> key={refundFocus ?? "all"} rowKey={({ item, entry }) => entry?.id ?? "option:" + item.refundId}
        dataSource={!invalidFocus && (refundFocus === null || locatedRefund) ? visibleCash : []} scroll={{ x: "max-content" }} pagination={{ pageSize: 10 }}
        compactRow={compact ? row => <RecordDetailStack>
          <RecordFacts items={[
            { key: "payment", label: t("原付款"), value: <>{period(row.item, true)}<div>{row.item.originalId}</div></>, wide: true },
            { key: "refund", label: t("原退款凭证"), value: <>{period(row.item, false)}<div>{row.item.refundId}</div></>, wide: true },
            { key: "time", label: t("退款发生时间"), value: at(row.item.occurredAt) },
            { key: "amount", label: t("退款金额"), value: <OrderMoney value={row.item.amount} currency={row.item.currency} /> },
            ...(row.entry ? [{ key: "entry", label: t("关联编号"), value: row.entry.id + " · " + t("关联修订") + " " + row.entry.revision
              + " · " + at(row.entry.recordedAt), wide: true }] : []),
            { key: "return", label: t("对应实物退回"), value: relatedReturn(row), wide: true },
            { key: "action", label: t("操作"), value: row.entry ? linked : action({ claim, action: "refund", item: row.item }) }
          ]} />
          <RecordDisclosure title={t("核对依据")}>{refundFacts(row)}</RecordDisclosure>
        </RecordDetailStack> : undefined} columns={[
        { title: t("原付款"), render: (_, { item }) => <DataTableText primary={period(item, true)} secondary={item.originalId} /> },
        { title: t("原退款凭证"), render: (_, { item }) => <DataTableText primary={period(item, false)} secondary={item.refundId} /> },
        { title: t("退款发生时间"), render: (_, { item }) => at(item.occurredAt) },
        { title: t("退款金额"), render: (_, { item }) => <OrderMoney value={item.amount} currency={item.currency} /> },
        { title: t("关联编号"), render: (_, { entry }) => entry ? <DataTableText primary={entry.id}
          secondary={t("关联修订") + " " + entry.revision + " · " + at(entry.recordedAt)} /> : "—" },
        { title: t("对应实物退回"), render: (_, row) => relatedReturn(row) },
        { title: t("操作"), render: (_, { entry, item }) => entry ? linked : action({ claim, action: "refund", item }) }
      ]} expandable={compact ? undefined : { expandedRowRender: refundFacts }} />
    </ListSection>}
    {active && <PurchaseReturnEditor edit={active} disabled={work.blocked} at={at} recovery={work.recovery}
      onClose={() => { if (live.current.edit === active) setEdit(undefined); }}
      submit={command => work.submit(claim, command, () => live.current.claim === claim && live.current.edit === active)} />}
  </RecordDetailStack>;
}
