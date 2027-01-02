/** 运输事实、原凭证、成本分类和服务端份额独立展示，所有金额保持原币种及原修订。 */
import { corePageKey, resolveCorePageLocation } from "@rental-os/core-contracts";
import { useCorePageHost } from "@rental-os/platform-admin/core";
import { Alert, Button, RecordDetailStack, RecordDisclosure, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import type { DispatchCostBasis, DispatchCostRecord } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { AssetPeriodLink } from "../catalog/AssetPeriodLink";
import { RENTAL_CATALOG_PAGES } from "../catalog/pages";
import { OrderMoney } from "../orders/OrderDetailSummary";
import { RENTAL_ORDER_PAGES, rentalOrderLocation } from "../orders/pages";
import { dispatchTime } from "./DispatchFacts";
import { dispatchCostGaps, dispatchCostSourceKinds, dispatchCostStates, useDispatchCostText } from "./cost-messages";

export function DispatchCostBasisFacts({ value, zone, check }: { value: DispatchCostBasis; zone: string; check(): void }) {
  const { t, locale } = useDispatchCostText();
  const { compact, toggle } = useCompactList();
  const host = useCorePageHost();
  const task = value.task;
  const target = task.kind === "carrier" ? rentalOrderLocation(task.orderId)
    : { coreId: "rental", pageId: task.kind === "route" ? RENTAL_ORDER_PAGES.dispatch.id : RENTAL_CATALOG_PAGES.transfers.id };
  const canOpen = () => {
    const page = host.pages.get(corePageKey(target.coreId, target.pageId));
    return !!page && host.canAccess(target.coreId, page.definition.permissions);
  };
  const open = () => {
    check();
    if (!canOpen()) return;
    const query = task.kind === "route" ? new URLSearchParams({ locationId: value.locationId,
      tab: "routes", routeId: task.routeId, revision: String(task.revision) })
      : task.kind === "transfer" ? new URLSearchParams({ assetId: task.assetId, transferId: task.transferId }) : undefined;
    host.navigate(resolveCorePageLocation(host.pages, target) + (query ? "?" + query : ""));
  };
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "kind", label: t("原运输类别"), value: t(task.kind === "route" ? "自营路线" : task.kind === "carrier" ? "原承运事件" : "原调拨事件") },
      ...(task.kind === "route" ? [{ key: "route", label: t("原路线与修订"), value: task.routeId + " · " + task.revision, wide: true }]
        : task.kind === "carrier" ? [{ key: "order", label: t("原订单"), value: task.orderId, wide: true },
          { key: "event", label: t("原执行事件编号"), value: task.eventId, wide: true }]
          : [{ key: "asset", label: t("单件资产"), value: task.assetId, wide: true },
            { key: "transfer", label: t("原调拨编号"), value: task.transferId, wide: true },
            { key: "event", label: t("原执行事件编号"), value: task.eventId, wide: true }]),
      { key: "site", label: t("地点"), value: value.locationId, wide: true },
      { key: "start", label: t("运输实际开始"), value: dispatchTime(value.startedAt, zone, locale) },
      { key: "through", label: t("运输依据截至"), value: dispatchTime(value.throughAt, zone, locale) },
      { key: "hash", label: t("原依据摘要"), value: value.hash, wide: true },
      { key: "gaps", label: t("原待核原因"), value: value.gaps.map(reason => t(dispatchCostGaps[reason] ?? reason)).join(" · ") || "—", wide: true },
      ...(canOpen() ? [{ key: "original", label: t("原运输执行依据"),
        value: <Button type="link" onClick={open}>{t("核对原运输任务")}</Button>, wide: true }] : [])
    ]} />
    <RecordDisclosure title={t("原运输数量与计量区间")}>
      <Alert type="info" title={t("计量区间沿本份运输成本依据，实际交接与库存恢复须核对原执行记录。")} />
      {toggle}<Table dataSource={value.goods} rowKey="key" pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "key", label: t("原物品键"), value: row.key, wide: true },
          { key: "asset", label: t("单件资产"), value: row.assetId ?? t("待核实") },
          { key: "group", label: t("型号"), value: row.itemGroupId },
          { key: "order", label: t("原订单"), value: row.orderId ?? "—", wide: true },
          { key: "allocation", label: t("原分配编号"), value: row.allocationId ?? "—", wide: true },
          { key: "quantity", label: t("数量"), value: row.quantity },
          { key: "loaded", label: t("原计量开始"), value: dispatchTime(row.loadedAt, zone, locale) },
          { key: "unloaded", label: t("原计量截至"), value: dispatchTime(row.unloadedAt, zone, locale) }
        ]} /> : undefined} columns={[
          { title: t("原物品键"), dataIndex: "key" }, { title: t("型号"), dataIndex: "itemGroupId" },
          { title: t("单件资产"), render: (_, row) => row.assetId ?? t("待核实") },
          { title: t("原订单"), render: (_, row) => row.orderId ?? "—" },
          { title: t("原分配编号"), render: (_, row) => row.allocationId ?? "—" },
          { title: t("数量"), dataIndex: "quantity" },
          { title: t("原计量开始"), render: (_, row) => dispatchTime(row.loadedAt, zone, locale) },
          { title: t("原计量截至"), render: (_, row) => dispatchTime(row.unloadedAt, zone, locale) }
        ]} />
    </RecordDisclosure>
  </RecordDetailStack>;
}

export function DispatchCostRecordFacts({ value, zone, check }: { value: DispatchCostRecord; zone: string; check(): void }) {
  const { t, locale } = useDispatchCostText();
  const { compact, toggle } = useCompactList();
  const money = (amount: number | null) => amount === null ? t("待核实") : <OrderMoney value={amount} currency={value.fields.currency} />;
  const classification = value.fields.classification;
  const documentLabel = value.fields.sourceKind === "carrier_bill" ? "承运账单号"
    : value.fields.sourceKind === "driver_voucher" ? "司机费用凭证号" : "结算凭证号";
  const month = businessDateKey(classification.serviceFrom, zone).slice(0, 7);
  const original = (row: DispatchCostRecord["shares"][number]) => <AssetPeriodLink payments month={month} check={check}
    subject={{ assetId: row.kind === "lot" ? "lot:" + row.id : row.id }} />;
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "id", label: t("原成本编号"), value: value.id, wide: true },
      { key: "revision", label: t("修订"), value: value.revision },
      { key: "status", label: t("状态"), value: t(dispatchCostStates[value.status]) },
      { key: "sourceKind", label: t("原费用凭证类型"), value: t(dispatchCostSourceKinds[value.fields.sourceKind] ?? "待核实") },
      { key: "currency", label: t("币种"), value: value.fields.currency },
      { key: "period", label: t("原成本服务期间"), value: dispatchTime(classification.serviceFrom, zone, locale)
        + " — " + dispatchTime(classification.serviceTo, zone, locale), wide: true },
      { key: "evidence", label: t("原分类依据"), value: classification.evidence, wide: true },
      { key: "method", label: t("原归集方式"), value: t(value.fields.allocationMethod === "actual_quantity_v1" ? "按已核实际运输数量归集" : "暂列待归集") },
      ...classification.allocations.map(row => ({ key: row.classification,
        label: t(row.classification === "capital" ? "资本化成本" : "日常费用"), value: money(row.amount) })),
      { key: "at", label: t("登记时间"), value: dispatchTime(value.recordedAt, zone, locale) },
      { key: "by", label: t("经办人"), value: value.recordedBy, wide: true }
    ]} />
    <RecordDisclosure title={t("原运输执行依据")}><DispatchCostBasisFacts value={value.source} zone={zone} check={check} /></RecordDisclosure>
    <RecordDisclosure title={t("原费用凭证行")}>
      {toggle}<Table dataSource={value.fields.lines} rowKey={row => JSON.stringify([row.issuer, row.document, row.line])}
        pagination={false} scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
          { key: "issuer", label: t("签发方"), value: row.issuer, wide: true },
          { key: "document", label: t(documentLabel), value: row.document, wide: true },
          { key: "line", label: t("凭证行号"), value: row.line },
          { key: "amount", label: t("原行金额"), value: money(row.amount) },
          { key: "tax", label: t("其中税额"), value: money(row.includedTax) }
        ]} /> : undefined} columns={[
          { title: t("签发方"), dataIndex: "issuer" }, { title: t(documentLabel), dataIndex: "document" },
          { title: t("凭证行号"), dataIndex: "line" }, { title: t("原行金额"), render: (_, row) => money(row.amount) },
          { title: t("其中税额"), render: (_, row) => money(row.includedTax) }
        ]} />
    </RecordDisclosure>
    <RecordDisclosure title={t("逐对象已核份额")}>
      <Table dataSource={value.shares} rowKey={row => row.kind + "/" + row.id} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
        compactRow={compact ? row => <RecordFacts items={[
          { key: "kind", label: t("原对象类型"), value: t(row.kind === "asset" ? "单件资产" : "经营批次") },
          { key: "id", label: t("原对象编号"), value: row.id, wide: true },
          { key: "group", label: t("型号"), value: row.itemGroupId },
          { key: "quantity", label: t("原对象数量"), value: row.quantity + " " + row.unit },
          { key: "amount", label: t("原份额金额"), value: money(row.amount) },
          { key: "capital", label: t("资本化成本"), value: money(row.capital) },
          { key: "expense", label: t("日常费用"), value: money(row.expense) },
          { key: "original", label: t("原对象"), value: original(row) }
        ]} /> : undefined} columns={[
          { title: t("原对象类型"), render: (_, row) => t(row.kind === "asset" ? "单件资产" : "经营批次") },
          { title: t("原对象编号"), dataIndex: "id" }, { title: t("型号"), dataIndex: "itemGroupId" },
          { title: t("原对象数量"), render: (_, row) => row.quantity + " " + row.unit },
          { title: t("原份额金额"), render: (_, row) => money(row.amount) },
          { title: t("资本化成本"), render: (_, row) => money(row.capital) },
          { title: t("日常费用"), render: (_, row) => money(row.expense) },
          { title: t("原对象"), render: (_, row) => original(row) }
        ]} />
    </RecordDisclosure>
    <RecordFacts items={[
      { key: "amount", label: t("待归集金额"), value: money(value.unassigned.amount) },
      { key: "capital", label: t("待归集资本化额"), value: money(value.unassigned.capital) },
      { key: "expense", label: t("待归集日常费用"), value: money(value.unassigned.expense) },
      { key: "reasons", label: t("原待核原因"), value: value.unassigned.reasons.map(reason => t(dispatchCostGaps[reason] ?? reason)).join(" · ") || "—", wide: true }
    ]} />
  </RecordDetailStack>;
}
