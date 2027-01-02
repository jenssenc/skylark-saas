/** 已授权订单的实物分配与原交接凭据。计费单位和核减金额沿审核单冻结依据读取。 */
import type { RentalAllocation, RentalOrder, RentalStockDisposition } from "@rental-os/rental-core";
import { Space } from "antd";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, DataTableStatus, DataTableText, RecordFacts, Table, useCompactList } from "@rental-os/platform-admin/ui";
import { detailResourceLabels } from "./orderDetailPresentation";

export function OrderAllocationHistory({ order, dispositions }: {
  order: Pick<RentalOrder, "id" | "lines" | "allocations">;
  dispositions?: readonly RentalStockDisposition[];
}) {
  const { t, locale } = useLocale();
  const { compact, toggle } = useCompactList();
  const at = (value: string) => new Date(value).toLocaleString(locale);
  const quantity = (value: number) => Number.isSafeInteger(value) && value > 0 ? value : t("待核实");
  const lineFor = (row: RentalAllocation) => row.orderId === order.id
    ? order.lines.find(line => line.id === row.orderLineId) : undefined;
  const received = new Map<string, RentalStockDisposition | null>();
  for (const item of dispositions ?? []) {
    const allocationId = item.allocation?.allocationId;
    if (allocationId && item.orderId === order.id) received.set(allocationId, received.has(allocationId) ? null : item);
  }
  const product = (row: RentalAllocation) => <DataTableText
    primary={row.metadata?.itemGroupName || row.assetNo || t("历史分配")}
    secondary={row.itemGroupId ?? t("未提供")} />;
  const line = (row: RentalAllocation) => {
    const source = lineFor(row);
    return <DataTableText primary={source?.itemGroupName ?? t("原订单行关联待核")}
      secondary={<>{row.orderLineId}{source && <><br />{t("订单行数量")} · {quantity(source.quantity)}</>}</>} />;
  };
  const status = (row: RentalAllocation) => <DataTableStatus variant="soft"
    tone={row.status === "picked_up" ? "info" : row.status === "returned" ? "success" : "neutral"}>
    {t(detailResourceLabels[row.status] ?? "待核实")}
  </DataTableStatus>;
  const pickup = (row: RentalAllocation) => {
    const receipt = row.metadata?.pickupReceipt;
    // 拆分后的各行沿用原领取凭据，原领取数量不能按拆分行重复累计。
    if (!receipt || !lineFor(row) || receipt.orderLineId !== row.orderLineId || !receipt.batchId || !receipt.sourceAllocationId
      || !Number.isSafeInteger(receipt.quantity) || receipt.quantity < row.quantity
      || !Number.isFinite(Date.parse(receipt.pickedUpAt)) || !Number.isFinite(Date.parse(receipt.recordedAt)))
      return t("原领取凭据待核");
    return <RecordFacts layout="rows" items={[
      { key: "at", label: t("实际领取时间"), value: <DataTableText primary={at(receipt.pickedUpAt)} secondary={receipt.pickedUpAt} /> },
      { key: "batch", label: t("原领取批次号"), value: receipt.batchId },
      { key: "source", label: t("原分配编号"), value: receipt.sourceAllocationId },
      { key: "quantity", label: t("原领取凭据数量"), value: receipt.quantity }
    ]} />;
  };
  const returned = (row: RentalAllocation) => {
    const receipt = row.metadata?.returnReceipt;
    if (!receipt && row.status !== "returned") return t("尚无实际归还凭据");
    // 只按原业务返回的分配关联展示仓库实收，不能把末批实收当作客户交回或计租截止。
    const stock = received.get(row.id);
    const warehouse = stock && row.status === "returned" && lineFor(row) && stock.allocation?.orderLineId === row.orderLineId
      && stock.itemGroupId === row.itemGroupId && stock.assetId === row.assetId && stock.quantity === row.quantity
      && stock.id && stock.returnBatchKey && Number.isFinite(Date.parse(stock.receivedAt))
      && (!receipt || stock.returnBatchKey === receipt.batchId && Date.parse(stock.receivedAt) >= Date.parse(receipt.returnedAt))
      ? stock : undefined;
    if (!receipt && warehouse) return <RecordFacts layout="rows" items={[
      { key: "at", label: t("仓库实收时间"), value: <DataTableText primary={at(warehouse.receivedAt)} secondary={warehouse.receivedAt} /> },
      { key: "batch", label: t("归还批次"), value: warehouse.returnBatchKey },
      { key: "quantity", label: t("本批入库数量"), value: warehouse.quantity },
      { key: "handover", label: t("本条分配的交回时间"), value: t("未单独记录") }
    ]} />;
    if (!receipt || !lineFor(row) || row.status !== "returned" || receipt.orderLineId !== row.orderLineId
      || !receipt.batchId || !receipt.sourceAllocationId || !Number.isSafeInteger(receipt.quantity)
      || receipt.quantity < 1 || receipt.quantity !== row.quantity || !Number.isFinite(Date.parse(receipt.returnedAt)))
      return t("原归还凭据待核");
    return <RecordFacts layout="rows" items={[
      { key: "at", label: t("实际归还时间"), value: <DataTableText primary={at(receipt.returnedAt)} secondary={receipt.returnedAt} /> },
      { key: "batch", label: t("归还批次"), value: receipt.batchId },
      { key: "source", label: t("原分配编号"), value: receipt.sourceAllocationId },
      { key: "quantity", label: t("本批实还数量"), value: receipt.quantity },
      ...(warehouse ? [{ key: "received", label: t("仓库实收时间"),
        value: <DataTableText primary={at(warehouse.receivedAt)} secondary={warehouse.receivedAt} /> }] : [])
    ]} />;
  };
  return <Space orientation="vertical" style={{ width: "100%" }}>
    <Alert type="info" showIcon title={t("分配数量按实物记录，套装收费数量与组件数量分别核对。已用及未用计费单位以审核单冻结依据为准。")}
      description={t("同一领取凭据可对应多条拆分分配，请逐批核对，勿重复累计原领取数量。缺失的历史凭据保留待核。")}/>
    {toggle}
    <Table<RentalAllocation> rowKey="id" pagination={false} dataSource={order.allocations} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "product", label: t("实际商品"), value: product(row), wide: true },
        { key: "line", label: t("订单行"), value: line(row), wide: true },
        { key: "id", label: t("分配编号"), value: row.id, wide: true },
        { key: "asset", label: t("资产"), value: row.assetNo ?? row.assetId ?? t("未提供") },
        { key: "quantity", label: t("本条分配数量"), value: quantity(row.quantity) },
        { key: "status", label: t("状态"), value: status(row) },
        { key: "pickup", label: t("领取原件"), value: pickup(row), wide: true },
        { key: "return", label: t("归还原件"), value: returned(row), wide: true }
      ]} /> : undefined}
      columns={[
        { title: t("实际商品"), render: (_, row) => product(row) },
        { title: t("订单行"), render: (_, row) => line(row) },
        { title: t("分配编号"), dataIndex: "id" },
        { title: t("资产 / 数量"), render: (_, row) => <DataTableText primary={quantity(row.quantity)} secondary={row.assetNo ?? row.assetId} /> },
        { title: t("状态"), render: (_, row) => status(row) },
        { title: t("领取原件"), render: (_, row) => pickup(row) },
        { title: t("归还原件"), render: (_, row) => returned(row) }
      ]} />
  </Space>;
}
