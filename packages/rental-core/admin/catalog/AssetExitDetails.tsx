/** 申请时点的权属、审批、处置和原款各有自己的凭据。敏感字段沿退出详情的当前投影。 */
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { corePageKey, resolveCorePageLocation, type CorePageLocation } from "@rental-os/core-contracts";
import { QueryState, useCorePageHost } from "@rental-os/platform-admin/core";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, Button, DataTableStatus, DataTableText, ListSection, RecordDetailStack, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { AssetExitConflict, AssetExitOrigin, AssetExitSource, AssetExitStatus, AssetExitView } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { rentalOrderLocation } from "../orders/pages";
import { rentalWorkOrderLocation } from "../work-orders/pages";
import { assetExitLocation, assetPeriodLocation, rentalAssetLocation, RENTAL_CATALOG_PAGES } from "./pages";
import { exitActions, exitTypes, receiptLimit, taxes, type ExitEdit } from "./AssetExitEditor";
import type { RentalCatalogPageContext } from "./page-context";
import { PurchaseReturnLookup } from "./PurchaseReturnLookup";
import { AssetExitPurchase } from "./AssetExitPurchase";

export const exitStates = { proposed: "待核对", blocked: "存在冲突", checked: "已核对", approved: "已批准", rejected: "已驳回", cancelled: "已撤销", disposed: "已交接" };
export const exitConflictLabels: Record<AssetExitConflict["code"], string> = {
  source_changed: "原始来源已变化", ownership: "权属或授权待核", expired: "批准已过期", quantity: "可用数量不足", in_use: "出租中",
  reservation: "存在预占", handover: "交接未完成", work_order: "养护工单", control: "人工管控", in_transit: "调拨在途",
  deposit: "押金待处理", composition: "固定组合", disposition: "归还处置", exited: "已退出"
};
export const funding = { unpaid: "未收款", partial: "部分收款", paid: "已收齐" };
const sources = { purchased: "自购", entrusted: "托管", leased: "租入", other: "其他来源", unknown: "来源待核" };
const owners = { tenant: "本租户", external: "外部所有权人", unknown: "权属待核" };
type CashRow = NonNullable<AssetExitView["cash"]>[number];

export function ExitStatus({ value }: { value: AssetExitStatus }) {
  const { t } = useLocale();
  return <DataTableStatus variant="soft" tone={value === "disposed" ? "success" : value === "blocked" ? "warning" : "neutral"}>{t(exitStates[value])}</DataTableStatus>;
}

export function ExitSource({ source }: { source: AssetExitSource }) {
  const { t, locale } = useLocale();
  const units = (quantity: number) => quantity == null ? t("待核实") : quantity + " " + source.unit;
  return <RecordFacts items={[
    { key: "name", label: t(source.target.kind === "asset" ? "单件资产" : "经营批次"), value: source.label + " · " + source.target.id },
    { key: "revision", label: t("原档案修订"), value: source.target.revision },
    { key: "location", label: t("地点"), value: source.target.locationId }, { key: "product", label: t("商品"), value: source.itemGroupId },
    { key: "source", label: t("取得来源"), value: source.acquisitionSources.map(value => t(sources[value])).join("、") },
    { key: "evidence", label: t("权属依据"), value: source.sourceReference ?? t("待核实") },
    { key: "owner", label: t("登记所有权人"), value: source.ownerName ?? t(owners[source.ownerKind]) },
    { key: "effective", label: t("生效时间"), value: new Intl.DateTimeFormat(locale, { timeZone: source.timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(source.effectiveFrom)) + " · " + source.timeZone },
    { key: "quantity", label: t("登记数量"), value: units(source.quantity) },
    { key: "exited", label: t("已退出数量"), value: units(source.exitedQuantity) },
    { key: "remaining", label: t("可退出数量"), value: units(source.remainingQuantity) },
    ...(source.target.kind === "lot" && source.remainingQuantity === 0 && source.exitedQuantity < source.quantity ? [{
      key: "transfer", label: t("批次拆并"), value: t("拆并后，剩余份额转入后继批次。累计退出只计实际交接数量。"), wide: true
    }] : [])
  ]} />;
}

export function AssetExitDetails({ context, view, check, control }: { context: RentalCatalogPageContext; view: AssetExitView;
  check(): void; control(edit: ExitEdit): React.ReactNode }) {
  const { t, locale } = useLocale(), host = useCorePageHost();
  const { record, history, conflicts, cash, timeZone, quantities, origins, historical } = view;
  const { compact, toggle } = useCompactList();
  const [params, setParams] = useSearchParams();
  const focus = params.get("cashEntry");
  const selected = cash?.find(row => row.id === focus);
  const focusPayment = (id?: string) => {
    check();
    const next = new URLSearchParams(params);
    next.delete("returnEntryId");
    if (id) next.set("cashEntry", id);
    else next.delete("cashEntry");
    setParams(next, { replace: true });
  };
  const clear = () => focusPayment();
  const byId = new Map(cash?.map(row => [row.id, row]));
  const related = new Map<string, string[]>();
  for (const item of cash ?? []) {
    const parent = item.originalReceiptId ?? item.correctsReversalId;
    if (!parent) continue;
    const children = related.get(parent) ?? [];
    children.push(item.id);
    related.set(parent, children);
  }
  const paymentLink = (id: string) => {
    const item = byId.get(id);
    return item ? <div key={id}>{compact && <div>{item.receiptReference}</div>}
      <Button type="link" onClick={() => focusPayment(id)}>{compact ? t("查看原件") : item.receiptReference}</Button>
    </div> : t("待核实");
  };
  const { source, fields, approval, disposition, funds } = record;
  const { target, sale } = fields;
  const formatter = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (iso: string) => formatter.format(new Date(iso));
  const period = (iso: string, tab: "recorded" | "investment", entry: string) => {
    const month = businessDateKey(iso, timeZone).slice(0, 7);
    return link(assetPeriodLocation(target.kind, target.id), month, { month, type: target.kind, tab, fromExit: record.id, entry }) ?? month;
  };
  const money = (value: number) => <OrderMoney value={value} currency={funds?.currency} />;
  const units = (value?: number | null) => value == null ? t("待核实") : value + " " + source.unit;
  const targetPage: CorePageLocation = target.kind === "asset" ? rentalAssetLocation(target.id)
    : { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.operatingLotDetail.id, params: { lotId: target.id } };
  function link(page: CorePageLocation, text: string, filter?: Record<string, string>) {
    const definition = host.pages.get(corePageKey(page.coreId, page.pageId))?.definition;
    if (!definition || !host.canAccess(page.coreId, definition.permissions)) return null;
    return <Button type="link" onClick={() => {
      check();
      if (host.canAccess(page.coreId, definition.permissions)) host.navigate(resolveCorePageLocation(host.pages, page)
        + (filter ? "?" + new URLSearchParams(filter) : ""));
    }}>{text}</Button>;
  }
  function conflictLink({ sourceId: id, resource }: AssetExitConflict) {
    if (!id) return null;
    switch (resource) {
      case "order": return link(rentalOrderLocation(id), id);
      case "work_order": return link(rentalWorkOrderLocation(id), id);
      case "composition": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.fixedCompositionDetail.id, params: { compositionId: id } }, id);
      case "control": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.controls.id }, id, { controlId: id });
      case "transfer": return link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.transfers.id }, id, { transferId: id });
      case "disposition": return link(rentalWorkOrderLocation(), id, target.kind === "asset" ? { assetId: target.id } : undefined);
    }
  }
  const issues = (rows: AssetExitConflict[]) => rows.map(row => <div key={[row.code, row.resource, row.sourceId].join(":")}>
    {t(exitConflictLabels[row.code])} {conflictLink(row)}</div>);
  const acquisition = (row: AssetExitOrigin) => link({ coreId: "rental", pageId: RENTAL_CATALOG_PAGES.acquisitionDetail.id,
    params: { acquisitionId: row.acquisitionId } }, compact ? t("查看原件") : row.sourceReference, { claimId: row.claimId });
  const claimExits = (row: AssetExitOrigin) => link(assetExitLocation(), t("资产退出"), {
    claimId: row.claimId, ...(historical && { asOf: view.observedAt }) });
  const transferPage = { coreId: "rental", pageId: RENTAL_CATALOG_PAGES.transfers.id };
  const transfers = target.kind === "asset" && host.canAccess("rental", RENTAL_CATALOG_PAGES.transfers.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitionDetail.permissions)
    ? origins?.find(origin => origin.receiptType === "asset_onboarding")?.transfers : null;
  const transferLink = (id: string) => link(transferPage, compact ? t("调拨详情") : id, { assetId: target.id, transferId: id });
  const paymentSource = (row: CashRow) => {
    const { basisReceipt, correctsReversalId } = row;
    const reversal = correctsReversalId ? byId.get(correctsReversalId) : undefined;
    const originalId = row.originalReceiptId ?? reversal?.originalReceiptId;
    if (!originalId && !correctsReversalId) return "—";
    const original = originalId && byId.get(originalId);
    const verified = original && original.action === "receive" && (!basisReceipt || (
      basisReceipt.id === original.id && basisReceipt.revision === original.revision
      && basisReceipt.operationId === original.operationId && basisReceipt.occurredAt === original.occurredAt));
    return <>
      {correctsReversalId && <div>{t("撤回记录")}{paymentLink(correctsReversalId)}</div>}
      <div>{t("原收款")}{verified ? paymentLink(original.id) : t("待核实")}</div>
    </>;
  };
  const cashTiming = (row: CashRow) => {
    // 撤回冲减原到账期。旧响应只有办理时间时，不能把撤回当月当作资金归属月。
    const effective = row.effectiveAt ?? (row.action === "reverse" ? undefined : row.occurredAt);
    return <>
      {effective && Number.isFinite(Date.parse(effective))
        ? <>{period(effective, "investment", row.id)}<div>{at(effective)}</div></>
        : t("资金发生时间待核")}
      {row.action === "reverse" && <div className="muted">{t("撤回时间")} · {at(row.occurredAt)}</div>}
    </>;
  };
  const paymentLimit = (row: CashRow) => {
    if (row.action !== "receive") return "—";
    const limit = receiptLimit(view, row);
    return limit == null ? t("待核实") : <OrderMoney value={limit} currency={row.currency} />;
  };
  const paymentActions = (row: CashRow) => {
    if (historical) return null;
    if (row.action === "reverse") return control({ view, action: "receive", reversal: row });
    if (row.action !== "receive") return null;
    return <>{control({ view, action: "refund", original: row })}{control({ view, action: "reverse", original: row })}</>;
  };
  const asOf = (recordedAt: string) => <Button onClick={() => {
    check();
    const next = new URLSearchParams(params);
    next.set("asOf", recordedAt);
    next.delete("cashEntry");
    next.delete("returnEntryId");
    next.delete("after");
    setParams(next);
  }}>{t("截至时点")}</Button>;
  return <RecordDetailStack>
    <ListSection title={t(exitTypes[fields.type])} extra={<>{toggle}<ExitStatus value={record.status} /></>}>
      <RecordFacts items={[
        { key: "id", label: t("退出单号"), value: record.id }, { key: "rev", label: t("修订"), value: record.revision },
        { key: "creator", label: t("申请人"), value: record.createdBy }, { key: "at", label: t("申请时间"), value: at(record.createdAt) + " · " + timeZone },
        { key: "quantity", label: t("退出数量"), value: fields.quantity + " " + source.unit }, { key: "recipient", label: t("接收方"), value: fields.recipient ?? "—" },
        ...(disposition ? [{ key: "after", label: t("本次交接后剩余"), value: units(quantities?.remainingAfterHandover) }] : []),
        { key: "currentExited", label: t(historical ? "已退出数量" : "当前累计退出"), value: units(quantities?.exitedQuantity) },
        { key: "currentRemaining", label: t(historical ? "当时可退出数量" : "当前可退出数量"), value: units(quantities?.remainingQuantity) },
        ...(target.kind === "lot" && quantities?.remainingQuantity === 0 && quantities.exitedQuantity < source.quantity ? [{
          key: "transfer", label: t("批次拆并"), value: t("拆并后，剩余份额转入后继批次。累计退出只计实际交接数量。"), wide: true
        }] : []),
        { key: "observation", label: t("截至时点"), value: at(view.observedAt) + " · " + timeZone },
        ...(funds ? [{ key: "state", label: t("收款状态"), value: t(funding[funds.status]) }] : []),
        { key: "location", label: t("处置地点"), value: fields.targetLocationId ?? "—" }, { key: "request", label: t("申请原因"), value: record.reason },
        { key: "proof", label: t("核对依据"), value: fields.evidenceReference }, { key: "owner", label: t("所有权人授权依据"), value: fields.ownerAuthorization ?? "—" },
        ...(sale ? [{ key: "price", label: t("出售总价"), value: <OrderMoney value={sale.amount} currency={sale.currency} /> },
          { key: "tax", label: t("税口径"), value: t(taxes[sale.taxBasis]) }, { key: "ref", label: t("原应收凭据"), value: sale.receivableReference }] : [])
      ]} />
      {conflicts.length > 0 && <Alert type="warning" title={t("存在冲突")} description={issues(conflicts)} />}
      {control({ view, action: "check" })}{control({ view, action: "approve" })}{control({ view, action: "reject" })}{control({ view, action: "cancel" })}
    </ListSection>
    <ListSection title={t("申请时经营档案")} extra={<>
      {link(targetPage, t("查看原件"), target.kind === "asset" ? { tab: "operating" } : undefined)}
      {link(assetPeriodLocation(target.kind, target.id), t("经营核对"), {
        month: businessDateKey(disposition?.handedOverAt ?? record.createdAt, timeZone).slice(0, 7), type: target.kind
      })}
    </>}>
      <ExitSource source={source} />
    </ListSection>
    {origins && host.canAccess("rental", RENTAL_CATALOG_PAGES.acquisitionDetail.permissions) &&
      <ListSection title={t("原接收关联")} extra={t("截至时点") + " · " + at(view.observedAt)}>
        {origins.length ?
        <Table rowKey="claimId" dataSource={origins} pagination={false} scroll={{ x: "max-content" }}
          compactRow={compact ? row => <RecordFacts items={[
            { key: "document", label: t("取得凭证"), value: row.sourceReference + " · " + row.supplierName + " · " + t("修订") + " " + row.documentRevision, wide: true },
            { key: "line", label: t("凭证行"), value: row.acquisitionId + " · " + row.lineId, wide: true },
            { key: "quantity", label: t("凭证数量"), value: row.lineQuantity + " " + (row.unit ?? t("待核实")) },
            { key: "linked", label: t("本行已关联接收"), value: row.receivedQuantity + " " + (row.unit ?? t("待核实")) },
            { key: "claim", label: t("原接收份额"), value: row.claimQuantity + " " + (row.unit ?? t("待核实")) + " · " + row.claimId, wide: true },
            { key: "source", label: t("原接收来源"), value: row.receiptId + " · " + t("原凭证修订") + " " + row.acquisitionRevision, wide: true },
            { key: "target", label: t(target.kind === "lot" ? "本批次份额" : "关联数量"), value: units(row.quantityInTarget) },
            { key: "quantityExited", label: t("实际交接数量"), value: disposition ? units(row.disposedQuantity) : "—" },
            { key: "place", label: t("地点"), value: row.locationId }, { key: "date", label: t("登记时间"), value: at(row.linkedAt) },
            { key: "actions", label: t("操作"), value: <>{acquisition(row)}{claimExits(row)}</>, wide: true }
          ]} /> : undefined} columns={[
          { title: t("取得凭证"), render: (_, row) => <DataTableText primary={acquisition(row) ?? row.sourceReference}
            secondary={row.supplierName + " · " + t("修订") + " " + row.documentRevision} /> },
          { title: t("凭证行"), render: (_, row) => <DataTableText primary={row.lineId} secondary={row.acquisitionId} /> },
          { title: t("凭证数量"), render: (_, row) => row.lineQuantity + " " + (row.unit ?? t("待核实")) },
          { title: t("本行已关联接收"), render: (_, row) => row.receivedQuantity + " " + (row.unit ?? t("待核实")) },
          { title: t("原接收份额"), render: (_, row) => <DataTableText primary={row.claimQuantity + " " + (row.unit ?? t("待核实"))} secondary={row.claimId} /> },
          { title: t("原接收来源"), render: (_, row) => <DataTableText primary={row.receiptId} secondary={t("原凭证修订") + " " + row.acquisitionRevision} /> },
          { title: t("地点"), dataIndex: "locationId" },
          { title: t(target.kind === "lot" ? "本批次份额" : "关联数量"), render: (_, row) => units(row.quantityInTarget) },
          { title: t("实际交接数量"), render: (_, row) => disposition ? units(row.disposedQuantity) : "—" },
          { title: t("登记时间"), render: (_, row) => at(row.linkedAt) },
          { title: t("操作"), render: (_, row) => claimExits(row) }
        ]} /> : <p>{t("暂未查到匹配的原接收份额")}</p>}
      </ListSection>}
    {transfers && transfers.length > 0 && <ListSection title={t("原接收至交接期间的调拨")}>
      <Table rowKey="id" dataSource={transfers} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "id", label: t("调拨记录"), value: <>{row.id} {transferLink(row.id)}</>, wide: true },
          { key: "status", label: t("状态"), value: t(row.status === "returned" ? "已返源" : "已签收") },
          { key: "revision", label: t("修订"), value: row.revision },
          { key: "from", label: t("调出地点"), value: row.fromLocationId, wide: true },
          { key: "to", label: t("目的地点"), value: row.toLocationId, wide: true },
          { key: "end", label: t("调拨结束地点"), value: row.status === "returned" ? row.fromLocationId : row.toLocationId, wide: true },
          { key: "startAt", label: t("实际调出"), value: at(row.dispatchedAt) },
          { key: "endAt", label: t("结束时间"), value: at(row.endedAt) }
        ]} /> : undefined} columns={[
          { title: t("调拨记录"), render: (_, row) => <DataTableText primary={transferLink(row.id) ?? row.id} secondary={t("修订") + " " + row.revision} /> },
          { title: t("实际调出"), render: (_, row) => at(row.dispatchedAt) },
          { title: t("调出地点"), dataIndex: "fromLocationId" }, { title: t("目的地点"), dataIndex: "toLocationId" },
          { title: t("状态"), render: (_, row) => <DataTableText primary={t(row.status === "returned" ? "已返源" : "已签收")} secondary={at(row.endedAt)} /> },
          { title: t("调拨结束地点"), render: (_, row) => row.status === "returned" ? row.fromLocationId : row.toLocationId }
        ]} />
    </ListSection>}
    {approval && <ListSection title={t("审批与实物交接")} extra={control({ view, action: "dispose" })}>
      <RecordFacts items={[
        { key: "approver", label: t("批准人"), value: approval.approvedBy }, { key: "version", label: t("批准修订"), value: approval.revision },
        { key: "valid", label: t("批准有效期"), value: at(approval.approvedAt) + " — " + at(approval.validUntil) },
        { key: "basis", label: t("批准依据"), value: approval.evidenceReference },
        ...(disposition ? [{ key: "at", label: t("实际交接时间"), value: at(disposition.handedOverAt) },
          { key: "operator", label: t("经办人"), value: disposition.recordedBy }, { key: "amount", label: t("实际交接数量"), value: units(disposition.quantity) },
          { key: "physical", label: t("交接凭据"), value: disposition.evidenceReference },
          { key: "source", label: t(disposition.sourceType === "asset_history" ? "资产历史" : "库存流水"), value: disposition.sourceId }] : [])
      ]} />
      {disposition && <PhysicalRecord context={context} view={view} />}
      {!historical && disposition && source.acquisitionSources.includes("purchased") && (fields.type === "retire" || fields.type === "return_to_owner") &&
        <PurchaseReturnLookup context={context} source={{ exitId: record.id }} />}
    </ListSection>}
    {(params.has("returnEntryId") || disposition && source.acquisitionSources.includes("purchased") && (fields.type === "retire" || fields.type === "return_to_owner")) &&
      <AssetExitPurchase context={context} view={view} at={at} link={link} compact={compact} />}
    {focus && !selected && <Alert type="warning" title={t("当前无法核对这笔处置款")} action={<Button onClick={clear}>{t("清除回款定位")}</Button>} />}
    {funds && cash && <ListSection title={t("处置回款")} extra={control({ view, action: "receive" })}>
      <RecordFacts items={[
        { key: "state", label: t("收款状态"), value: t(funding[funds.status]) }, { key: "currency", label: t("币种"), value: funds.currency },
        { key: "received", label: t("实收"), value: money(funds.received) }, { key: "reversed", label: t("已撤回"), value: money(funds.reversed) },
        { key: "refunded", label: t("已退款"), value: money(funds.refunded) }, { key: "net", label: t("净回款"), value: money(funds.netReceived) },
        { key: "remaining", label: t("待收金额"), value: money(funds.outstanding) }
      ]} />
      {selected && <Alert type="info" title={t("已定位原处置款，收款汇总仍按整单显示")}
        description={selected.receiptReference} action={<Button onClick={clear}>{t("清除回款定位")}</Button>} />}
      <Table key={focus ?? "all"} dataSource={focus ? cash.filter(row => row === selected) : cash} rowKey="id" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "action", label: t("动作"), value: t(row.correctsReversalId ? "更正收款登记" : exitActions[row.action]) },
          { key: "revision", label: t("修订"), value: row.revision },
          { key: "ref", label: t("资金凭证编号"), value: row.receiptReference + " · " + row.id, wide: true },
          { key: "amount", label: t("金额"), value: <OrderMoney value={row.amount} currency={row.currency} /> },
          { key: "limit", label: t("本笔未调整余额"), value: paymentLimit(row) },
          { key: "net", label: t("登记后净回款"), value: money(row.balanceAfter.netReceived) },
          { key: "open", label: t("登记后待收"), value: money(row.balanceAfter.outstanding) },
          { key: "paid", label: t("资金归属月"), value: cashTiming(row), wide: true },
          { key: "recorded", label: t("登记月份"), value: <>{period(row.recordedAt, "recorded", row.id)} {at(row.recordedAt)}</>, wide: true },
          { key: "operator", label: t("经办人"), value: row.recordedBy, wide: true },
          { key: "op", label: t("原操作号"), value: row.operationId, wide: true },
          { key: "proof", label: t("核对依据"), value: row.evidenceReference, wide: true },
          { key: "parent", label: t("查看原件"), value: paymentSource(row), wide: true },
          { key: "history", label: t("调整履历"), value: related.get(row.id)?.map(paymentLink), wide: true },
          ...(historical ? [] : [{ key: "actions", label: t("操作"), value: paymentActions(row), wide: true }])
        ]} /> : undefined} columns={[
        { title: t("动作"), render: (_, row) => <DataTableText primary={t(row.correctsReversalId ? "更正收款登记" : exitActions[row.action])}
          secondary={t("修订") + " " + row.revision} /> },
        { title: t("资金凭证编号"), render: (_, row) => <DataTableText primary={row.receiptReference} secondary={row.id} /> },
        { title: t("查看原件"), render: (_, row) => paymentSource(row) },
        { title: t("调整履历"), render: (_, row) => related.get(row.id)?.map(paymentLink) ?? "—" },
        { title: t("金额"), render: (_, row) => <OrderMoney value={row.amount} currency={row.currency} /> },
        { title: t("登记后净回款"), render: (_, row) => money(row.balanceAfter.netReceived) },
        { title: t("登记后待收"), render: (_, row) => money(row.balanceAfter.outstanding) },
        { title: t("本笔未调整余额"), render: (_, row) => paymentLimit(row) },
        { title: t("资金归属月"), render: (_, row) => cashTiming(row) },
        { title: t("登记月份"), render: (_, row) => <>{period(row.recordedAt, "recorded", row.id)}<br />{at(row.recordedAt)}</> },
        { title: t("原操作号"), dataIndex: "operationId" },
        { title: t("经办人"), dataIndex: "recordedBy" }, { title: t("核对依据"), dataIndex: "evidenceReference" },
        ...(historical ? [] : [{ title: t("操作"), render: (_: unknown, row: CashRow) => paymentActions(row) }])
      ]} />
    </ListSection>}
    <ListSection title={t("办理履历")}><Table rowKey="revision" dataSource={history} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "revision", label: t("修订"), value: row.revision }, { key: "action", label: t("动作"), value: t(exitActions[row.action]) },
        { key: "state", label: t("状态"), value: <ExitStatus value={row.status} /> }, { key: "time", label: t("登记时间"), value: at(row.recordedAt) },
        { key: "operator", label: t("经办人"), value: row.recordedBy, wide: true },
        { key: "op", label: t("原操作号"), value: row.operationId, wide: true },
        { key: "reason", label: t("办理原因"), value: row.reason, wide: true },
        ...(row.conflicts.length ? [{ key: "conflicts", label: t("冲突"), value: issues(row.conflicts), wide: true }] : []),
        { key: "view", label: t("操作"), value: asOf(row.recordedAt) }
      ]} /> : undefined} columns={[
      { title: t("修订"), dataIndex: "revision" }, { title: t("动作"), render: (_, row) => t(exitActions[row.action]) },
      { title: t("状态"), render: (_, row) => <ExitStatus value={row.status} /> }, { title: t("经办人"), dataIndex: "recordedBy" },
      { title: t("登记时间"), render: (_, row) => at(row.recordedAt) }, { title: t("办理原因"), dataIndex: "reason" },
      { title: t("原操作号"), dataIndex: "operationId" }, { title: t("冲突"), render: (_, row) => issues(row.conflicts) },
      { title: t("操作"), render: (_, row) => asOf(row.recordedAt) }
    ]} /></ListSection>
  </RecordDetailStack>;
}

function PhysicalRecord({ view, context }: { view: AssetExitView; context: RentalCatalogPageContext }) {
  const host = useCorePageHost(), { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const { id, disposition, source, tenantId, workspaceId, fields } = view.record, { target } = source;
  const allowed = () => context.currentScopeKey() === context.scopeKey && host.canAccess("rental", RENTAL_CATALOG_PAGES.assets.permissions)
    && host.canAccess("rental", RENTAL_CATALOG_PAGES.exitDetail.permissions);
  const query = useQuery({ queryKey: ["rental-core", "exit-physical", context.scopeKey, id, disposition?.sourceId],
    enabled: open && allowed(), gcTime: 0, retry: false, queryFn: async ({ signal }) => {
      if (!disposition || !allowed()) throw new Error(t("原始记录待核"));
      if (disposition.sourceType === "asset_history") {
        const records = await context.api.assetStatusHistory(target.id, { signal });
        if (signal.aborted || !allowed()) throw new Error(t("经营读取受限"));
        return records.find(row => row.tenantId === tenantId && row.workspaceId === workspaceId && row.id === disposition.sourceId
          && row.assetId === target.id && row.source === "disposition" && row.sourceId === id && row.operator === disposition.recordedBy
          && row.toStatus === "disabled") ?? null;
      }
      const rows = await context.api.stockLedger({ itemGroupId: source.itemGroupId, locationId: target.locationId, batchNo: target.id, sourceDocumentNo: id }, { signal });
      if (signal.aborted || !allowed()) throw new Error(t("经营读取受限"));
      return rows.find(row => row.tenantId === tenantId && row.workspaceId === workspaceId && row.id === disposition.sourceId
        && row.batchNo === target.id && row.sourceDocumentNo === id && row.locationId === target.locationId && row.itemGroupId === source.itemGroupId
        && row.operator === disposition.recordedBy && row.entryKind === "single" && row.quantityDelta === -disposition.quantity
        && row.onHandBefore - row.onHandAfter === disposition.quantity && row.operationType === (fields.type === "scrap" ? "scrap" : "retire")) ?? null;
    } });
  if (!allowed()) return null;
  const row = query.isSuccess && query.fetchStatus === "idle" && !query.isPlaceholderData && query.data;
  return <>
    <Button onClick={() => setOpen(!open)}>{t(open ? "收起原件" : "查看原件")}</Button>
    {open && <QueryState loading={query.isPending || query.isFetching} error={query.error} onRetry={() => query.refetch({ throwOnError: true })}>
      {row ? <RecordFacts items={[
        { key: "id", label: t("原始记录"), value: row.id }, { key: "user", label: t("经办人"), value: row.operator },
        { key: "at", label: t("登记时间"), value: new Intl.DateTimeFormat(locale, { timeZone: view.timeZone, dateStyle: "medium", timeStyle: "medium" }).format(new Date(row.createdAt)) },
        { key: "diff", label: t("变更"), value: "toStatus" in row ? (row.fromStatus ?? "—") + " → " + row.toStatus : row.onHandBefore + " → " + row.onHandAfter },
        { key: "why", label: t("原因"), value: row.reason }
      ]} /> : <Alert type="warning" title={t("原始记录待核")} />}
    </QueryState>}
  </>;
}
