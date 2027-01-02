/** 退出详情中的原接收、退回和退款核对。办理回到原凭证，待核结果沿采购原操作读取。 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CorePageLocation } from "@rental-os/core-contracts";
import { QueryState } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Select, Table } from "@rental-os/platform-admin/ui";
import { exitPurchaseRefunds, type AssetExitOrigin, type AssetExitView, type PurchaseRefund } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import type { RentalCatalogPageContext } from "./page-context";
import { assetExitLocation, assetPeriodLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { usePurchaseReturnOperation } from "./PurchaseReturnOperation";

interface Props {
  context: RentalCatalogPageContext;
  compact: boolean;
  view: AssetExitView;
  at(instant: string): string;
  link(page: CorePageLocation, text: string, filter?: Record<string, string>): ReactNode;
}

export function AssetExitPurchase({ context, view, at, link, compact }: Props) {
  const { t } = useLocale();
  const cache = useQueryClient();
  const work = usePurchaseReturnOperation(context);
  const { record, historical, purchaseHandover } = view;
  const [params, setParams] = useSearchParams();
  const focus = params.get("returnEntryId"), claimId = params.get("claimId");
  const sources = view.origins?.filter(row => row.purchase) ?? [];
  const [selection, select] = useState(historical ? undefined : work.pending?.claimId);
  const origin = claimId ? sources.find(row => row.claimId === claimId) : sources.find(row => row.claimId === selection) ?? sources[0];
  const purchase = origin?.purchase;
  const pending = work.pending?.claimId;
  const pendingHere = !historical && sources.some(row => row.claimId === pending);
  const recovering = useRef(false);
  useEffect(() => {
    // 原键核实后在本页或其它标签清除。未知或失去读权时保留原引用。
    if (recovering.current && !pending && !work.blocked) {
      void cache.invalidateQueries({ queryKey: ["rental-core", "asset-exit", context.scopeKey, record.id] });
    }
    recovering.current = pendingHere || recovering.current && work.busy;
  }, [cache, context.scopeKey, record.id, pendingHere, pending, work.busy, work.blocked]);
  if (!work.read()) return null;
  if (work.denied) return historical ? null : work.recovery;
  const clear = <Button disabled={work.busy} onClick={() => {
    work.check();
    const next = new URLSearchParams(params);
    next.delete("returnEntryId");
    setParams(next, { replace: true });
  }}>{t("清除退回定位")}</Button>;
  // 份额读口包含其它退出单的历史。只接纳当前交接下的原关联编号。
  const entries = focus ? purchase?.entries.filter(row => row.id === focus && row.exitId === record.id
    && row.physicalId === record.disposition?.sourceId && row.exitRevision === record.disposition.revision) : purchase?.entries;
  if (focus && entries?.length !== 1) return <Alert type="warning" title={t("当前无法核对这笔实物退回")} action={clear} />;
  if (!purchase || !origin || !record.disposition || !entries) return null;
  const units = (quantity: number) => quantity + " " + record.source.unit;
  const openClaim = link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id,
    params: { acquisitionId: origin.acquisitionId } }, t("核对接收份额"), { returnClaimId: origin.claimId, ...(focus && { returnEntryId: focus }) });
  const exit = (id: string, returnEntryId: string | null) => {
    if (id === record.id && returnEntryId === focus) return id;
    const action = link(assetExitLocation(id), compact ? t("查看详情") : id,
      { claimId: origin.claimId, ...(returnEntryId && { returnEntryId }), ...(historical && { asOf: view.observedAt }) });
    return compact ? <>{id} {action}</> : action ?? id;
  };
  return <RecordDetailStack>
    {pendingHere && work.recovery}
    <ListSection title={t("采购实物退回")} extra={!historical && !work.busy && openClaim}>
      {purchaseHandover && <RecordFacts items={[
        { key: "physical", label: t("实际交接数量"), value: units(record.disposition.quantity) },
        { key: "linked", label: t("已关联"), value: units(purchaseHandover.linkedQuantity) },
        { key: "left", label: t("未关联"), value: units(purchaseHandover.unlinkedQuantity) },
        ...(purchaseHandover.availableQuantity === null ? [] : [{ key: "available", label: t("本次最多可关联"),
          value: units(purchaseHandover.availableQuantity) }])
      ]} />}
      {!claimId && sources.length > 1 && <Select aria-label={t("原接收份额")} value={origin.claimId} onChange={select} disabled={work.busy}
        options={sources.map(row => ({ value: row.claimId, label: [row.sourceReference, row.supplierName, row.claimId].join(" · ") }))} />}
      <RecordFacts items={[
        { key: "line", label: t("凭证行"), value: origin.sourceReference + " · " + origin.lineId },
        { key: "claim", label: t("原接收份额编号"), value: origin.claimId },
        { key: "quantity", label: t("原接收份额"), value: units(origin.claimQuantity) },
        { key: "returned", label: t("已关联退回数量"), value: units(purchase.returnedQuantity) },
        { key: "remaining", label: t("份额内剩余数量"), value: units(purchase.remainingQuantity) },
        { key: "used", label: t("退出单") + " · " + t("已关联"), value: units(purchase.linkedQuantity) },
        ...(purchase.availableQuantity === null || purchaseHandover && sources.length === 1 ? [] : [
          { key: "limit", label: t("原接收份额") + " · " + t("本次最多可关联"), value: units(purchase.availableQuantity) }
        ])
      ]} />
      {purchase.options && purchase.options.length > 0 && <>
        <p>{t("按供应方和原交接凭据核对，每笔可关联数量以原接收和拆并份额为限。")}</p>
        {purchase.options.length > 1 && <p>{t("各根份额共用同一交接余量，请逐笔核对可关联数量。")}</p>}
        {purchase.options.map(row => <div key={"option:" + (row.rootId ?? "asset")}>
          {row.rootId ?? t("单件资产")} · {t("本次最多可关联")} {units(row.availableQuantity)}
        </div>)}
      </>}
      {focus && <Alert type="info" title={t("已定位本次退回，汇总仍按原范围显示")} description={focus} action={clear} />}
      {entries.length > 0 && <Table key={focus ?? origin.claimId} rowKey="id" dataSource={entries} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "exit", label: t("退出单"), value: exit(row.exitId, row.id), wide: true },
          { key: "revision", label: t("原交接修订"), value: row.exitRevision }, { key: "qty", label: t("退回数量"), value: units(row.quantity) },
          { key: "recipient", label: t("接收方"), value: row.recipient },
          { key: "place", label: t("地点"), value: row.targetLocationId ? row.locationId + " → " + row.targetLocationId : row.locationId },
          { key: "target", label: t("经营对象"), value: row.targetId + " · " + (row.rootId ?? t("单件资产")), wide: true },
          { key: "physical", label: t("交接原件"), value: row.physicalId + " · " + at(row.handedOverAt), wide: true },
          { key: "entry", label: t("关联编号"), value: row.id + " · " + at(row.recordedAt), wide: true },
          { key: "version", label: t("关联修订"), value: row.revision }, { key: "document", label: t("原凭证修订"), value: row.acquisitionRevision },
          { key: "operation", label: t("原操作号"), value: row.operationId, wide: true }
        ]} /> : undefined} columns={[
        { title: t("退出单"), render: (_, row) => <DataTableText primary={exit(row.exitId, row.id)} secondary={t("原交接修订") + " " + row.exitRevision} /> },
        { title: t("退回数量"), render: (_, row) => units(row.quantity) },
        { title: t("接收方"), render: (_, row) => <DataTableText primary={row.recipient}
          secondary={row.targetLocationId ? row.locationId + " → " + row.targetLocationId : row.locationId} /> },
        { title: t("经营对象"), render: (_, row) => <DataTableText primary={row.targetId} secondary={row.rootId ?? t("单件资产")} /> },
        { title: t("交接原件"), render: (_, row) => <DataTableText primary={row.physicalId} secondary={at(row.handedOverAt)} /> },
        { title: t("关联编号"), render: (_, row) => <DataTableText primary={row.id} secondary={t("关联修订") + " " + row.revision + " · " + at(row.recordedAt)} /> },
        { title: t("原凭证修订"), dataIndex: "acquisitionRevision" }, { title: t("原操作号"), dataIndex: "operationId" }
      ]} />}
    </ListSection>
    {!work.busy && <ExitRefunds key={origin.claimId} context={context} view={view} at={at} link={link} compact={compact}
      origin={origin} work={work} exit={exit} />}
  </RecordDetailStack>;
}

function ExitRefunds({ context, view, at, link, origin, work, exit, compact }: Props & {
  origin: AssetExitOrigin; work: ReturnType<typeof usePurchaseReturnOperation>; exit(id: string, returnEntryId: string | null): ReactNode;
}) {
  const { t } = useLocale();
  const readable = work.readRefunds;
  const { claimId } = origin;
  const read = useQuery({ queryKey: [...work.queryKey, "exit-refunds", view.record.id, claimId, view.observedAt, view.historical],
    enabled: readable(), retry: false, gcTime: 0, refetchOnMount: "always", meta: { liveRefresh: false },
    queryFn: ({ signal }) => work.protect(async () => {
      if (!readable()) throw new Error(t("采购退回读取受限"));
      const response = await context.api.purchaseReturns({ claimId }, { signal });
      if (signal.aborted || !readable()) throw new Error(t("采购退回读取受限"));
      const rows = exitPurchaseRefunds(view, claimId, response);
      if (rows === undefined) throw new Error(t("采购退回原件已变化，请重新核对"));
      return rows;
    })
  });
  if (!readable()) return null;
  const rows = read.isSuccess && read.fetchStatus === "idle" && !read.isPlaceholderData ? read.data : undefined;
  const period = (item: PurchaseRefund, paid: boolean) => {
    const ref = paid ? item.originalReference : item.reference;
    const action = link(assetPeriodLocation(item.kind, paid ? item.originalTargetId : item.targetId), compact ? t("经营核对") : ref, {
      month: businessDateKey(paid ? item.paidAt : item.occurredAt, view.timeZone).slice(0, 7),
      type: item.kind, tab: "payments", entry: paid ? item.originalId : item.refundId
    });
    return compact ? <>{ref} {action}</> : action ?? ref;
  };
  return <ListSection title={t("采购退款")}>
    <QueryState loading={read.isFetching || read.isPending} error={read.error} onRetry={() => read.refetch({ throwOnError: true })}>
      {rows === null && <Alert type="info" title={t("原资金凭证待核对")} />}
      {rows && <Table rowKey="id" dataSource={rows} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "physical", label: t("对应实物退回"), wide: true, value: row.exitId ? <>{exit(row.exitId, row.returnId)}<div>{row.returnId}</div></>
            : <DataTableStatus variant="soft" tone="neutral">{t("仅退款")}</DataTableStatus> },
          { key: "amount", label: t("退款金额"), value: <OrderMoney value={row.refund.amount} currency={row.refund.currency} /> },
          { key: "time", label: t("发生时间"), value: at(row.refund.occurredAt) },
          { key: "receipt", label: t("原退款凭证"), value: period(row.refund, false), wide: true },
          { key: "original", label: t("原付款"), value: <>{period(row.refund, true)}<div>{row.refund.originalTargetId}</div></>, wide: true },
          { key: "id", label: t("关联编号"), value: row.id + " · " + at(row.recordedAt), wide: true },
          { key: "operation", label: t("原操作号"), value: row.operationId, wide: true }
        ]} /> : undefined} columns={[
        { title: t("对应实物退回"), render: (_, row) => row.exitId
          ? <DataTableText primary={exit(row.exitId, row.returnId)} secondary={row.returnId} />
          : <DataTableStatus variant="soft" tone="neutral">{t("仅退款")}</DataTableStatus> },
        { title: t("退款金额"), render: (_, row) => <OrderMoney value={row.refund.amount} currency={row.refund.currency} /> },
        { title: t("原退款凭证"), render: (_, row) => <DataTableText primary={period(row.refund, false)} secondary={at(row.refund.occurredAt)} /> },
        { title: t("原付款"), render: (_, row) => <DataTableText primary={period(row.refund, true)} secondary={row.refund.originalTargetId} /> },
        { title: t("关联编号"), render: (_, row) => <DataTableText primary={row.id} secondary={at(row.recordedAt)} /> },
        { title: t("原操作号"), dataIndex: "operationId" }
      ]} />}
    </QueryState>
  </ListSection>;
}
