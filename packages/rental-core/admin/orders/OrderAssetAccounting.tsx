/** 金额及自然月均来自原单经营读口，同一笔租金的服务、登记和现金视图分别核对。 */
import type { ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, RecordDetailStack, RecordDisclosure, RecordFacts, Table, Tabs, useCompactList } from "@rental-os/platform-admin/ui";
import { rentCashTargetKey, type AssetAccounting, type AssetAccountingLine, type AssetCashPortion } from "@rental-os/rental-core";
import { businessDateKey } from "@rental-os/rental-core/business-day";
import { accountingIssues as issues, accountingMetrics } from "../catalog/asset-accounting-messages";
import { AssetCompensationDetails } from "../catalog/AssetCompensationDetails";
import { OrderMoney } from "./OrderDetailSummary";
import { AssetPeriodLink, rentSubject } from "../catalog/AssetPeriodLink";
import { rentalOrderSessionIdentity, useRentalOrderContext } from "./page-context";
import { RentAssetLink } from "./RentAssetShares";
import { detailChargeLabels } from "./orderDetailPresentation";
import styles from "./OrderDetail.module.css";

const movementLabels = { receipt: "订单实收", refund: "客户实退", allocation: "企业本单核销", reversal: "企业核销冲销" };
type LineAsset = AssetAccountingLine["assets"][number];

// 原行和核减共用报价行号。核减编码沿用期间分录的身份，不占用原行的现金目标。
function accountingLineKey(line: AssetAccountingLine) {
  return line.reductionCode ? JSON.stringify(["reduction", line.reductionCode, line.quoteLine]) : rentCashTargetKey(line);
}

function cashEntryKey(line: AssetAccountingLine, part: AssetCashPortion) {
  return JSON.stringify([accountingLineKey(line), part.eventId, part.allocationId ?? part.eventId, part.reversalId]);
}

// 期间链接只定位已获权的原单。跨月用服务月分开，冲销和多笔收款用各自的原分录键分开。
function findOrderEntry(snapshot: AssetAccounting, params: URLSearchParams) {
  const key = params.get("entry"), month = params.get("month"), metric = params.get("metric");
  const assetId = params.get("fromAsset"), recordedAt = params.get("recordedAt");
  for (const line of snapshot.lines) {
    const asset = line.assets.find(row => row.assetId === assetId);
    if (!asset) continue;
    if (metric === "rent" && accountingLineKey(line) === key && line.recordedAt === recordedAt) {
      const slice = asset.months.find(row => row.month === month);
      if (slice) return { line, asset, month: slice.month, amount: slice.amount, part: undefined };
    }
    const part = asset.cashEntries?.find(row => row.metric === metric && row.recordedAt === recordedAt && cashEntryKey(line, row) === key);
    if (part && Number.isFinite(Date.parse(part.occurredAt)) && businessDateKey(part.occurredAt, snapshot.timeZone).slice(0, 7) === month)
      return { line, asset, month, amount: part.amount, part };
  }
}

export function OrderAssetAccounting({ snapshot, pendingReason, renderFundingSource }: {
  snapshot: AssetAccounting; pendingReason(quoteLine: number, reason: string): string;
  renderFundingSource?(eventId: string): ReactNode;
}) {
  const { t, locale } = useLocale();
  const originalFunding = renderFundingSource ?? ((eventId: string) => eventId);
  const { compact, toggle } = useCompactList();
  const [params] = useSearchParams();
  const fromPeriod = params.has("fromAsset");
  const located = fromPeriod ? findOrderEntry(snapshot, params) : undefined;
  const { getSession, session, runtime } = useRentalOrderContext();
  const scope = rentalOrderSessionIdentity(session, runtime.currentSessionEpoch());
  const check = () => {
    if (scope !== rentalOrderSessionIdentity(getSession(), runtime.currentSessionEpoch()))
      throw new DOMException(t("经营范围已变化"), "AbortError");
  };
  const { currency, cash, timeZone } = snapshot;
  // 只认同一原费用编码和同币金额的唯一关联。冲回和替代费用各有自己的原行，不能按损失净额倒推。
  const charges = new Map<string, { amount: number; label: string } | null>();
  for (const loss of snapshot.compensations ?? []) for (const charge of loss.charges) {
    charges.set(charge.code, charges.has(charge.code) || currency !== loss.currency ? null : {
      amount: charge.amount, label: loss.target ? "已关联原损失" : "原损失已定位，资产待核"
    });
  }
  const attribution = (fee: AssetAccounting["fees"][number]) => {
    if (fee.linked) return t("已关联确认租金");
    const loss = fee.type === "damage" ? charges.get(fee.code) : undefined;
    return t(loss && loss.amount === fee.amount ? loss.label : "待核实");
  };
  const time = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: "medium", timeStyle: "medium" });
  const at = (value: string) => Number.isFinite(Date.parse(value)) ? time.format(new Date(value)) : t("待核实");
  // 晚登记的原收付可跨经营月。按经营日历定位对应口径，金额直接使用逐件归属结果。
  const cashDate = (line: AssetAccountingLine, asset: LineAsset, part: AssetCashPortion, basis: "current" | "recorded") => {
    const instant = basis === "recorded" ? part.recordedAt : part.occurredAt;
    if (!Number.isFinite(Date.parse(instant))) return t("待核实");
    // 按原分录键定位，不能用金额或发生时间猜测同单的多笔实收。
    const key = cashEntryKey(line, part);
    return <><AssetPeriodLink subject={asset} month={businessDateKey(instant, timeZone).slice(0, 7)} check={check}
      metric={part.metric} basis={basis} origin={{ orderId: snapshot.orderId, key }} /><br />{at(instant)}</>;
  };
  const money = (amount: number | null | undefined) => amount == null ? t("待核实") : <OrderMoney value={amount} currency={currency} />;
  const source = (line: AssetAccountingLine) => {
    if (line.reductionCode) return t("租金核减") + " · " + line.reductionCode;
    if (!line.target) return t("原报价租金");
    return t(line.target.kind === "exchange" ? "换货租金" : "续租租金") + " · " + line.target.id;
  };
  const cashValue = (line: AssetAccountingLine, amount?: number) => line.reductionCode ? t("不适用") : money(amount);
  const rentMonth = (line: AssetAccountingLine, asset: LineAsset, serviceMonth: string, basis: "current" | "recorded") =>
    <AssetPeriodLink subject={asset} month={basis === "recorded" ? line.recordedMonth : serviceMonth} metric="rent" basis={basis} check={check}
      origin={{ orderId: snapshot.orderId, key: accountingLineKey(line), serviceMonth }} />;
  const hasDetails = (line: AssetAccountingLine, asset: LineAsset) => asset.months.length > 0 || !line.reductionCode &&
    (Boolean(asset.cashEntries?.length) || !!asset.cash && asset.cashEntries == null);
  const holdingLabel = (asset: LineAsset) => t(rentSubject(asset)?.kind === "lot" ? "计租内数量加权小时" : "计租内实际持有小时");
  const hours = (value: number) => (value / 3600000).toLocaleString(locale, { maximumFractionDigits: 6 });
  const assetDetails = (line: AssetAccountingLine, asset: LineAsset) => <RecordDetailStack>
    {asset.months.length > 0 && <Table rowKey="month" dataSource={asset.months} pagination={false} scroll={{ x: "max-content" }}
      compactRow={compact ? part => <RecordFacts items={[
        { key: "service", label: t("服务月份"), value: rentMonth(line, asset, part.month, "current") },
        { key: "recorded", label: t("登记月份"), value: rentMonth(line, asset, part.month, "recorded") },
        { key: "holding", label: holdingLabel(asset), value: hours(part.weightMillis) },
        { key: "rounding", label: t("舍入尾差"), value: money(part.roundingCent / 100) },
        { key: "amount", label: t("已确认归属"), value: money(part.amount) }
      ]} /> : undefined} columns={[
        { title: t("服务月份"), render: (_, part) => rentMonth(line, asset, part.month, "current") },
        { title: t("登记月份"), render: (_, part) => rentMonth(line, asset, part.month, "recorded") },
        { title: holdingLabel(asset), render: (_, part) => hours(part.weightMillis) },
        { title: t("舍入尾差"), render: (_, part) => money(part.roundingCent / 100) },
        { title: t("已确认归属"), render: (_, part) => money(part.amount) }
      ]} />}
    {!line.reductionCode && (asset.cashEntries?.length ? <Table<AssetCashPortion> rowKey={part => JSON.stringify([part.eventId, part.allocationId, part.reversalId])}
      dataSource={asset.cashEntries} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? part => <RecordFacts items={[
        { key: "source", label: t("资金来源"), value: t(accountingMetrics[part.metric]) },
        { key: "amount", label: t("已确认归属"), value: money(part.amount) },
        { key: "occurred", label: t("资金发生月"), value: cashDate(line, asset, part, "current") },
        { key: "recorded", label: t("登记月份"), value: cashDate(line, asset, part, "recorded") },
        { key: "event", label: t("原资金流水号"), value: originalFunding(part.eventId), wide: true },
        { key: "allocation", label: t("现金归属记录号"), value: part.allocationId ?? "—", wide: true },
        { key: "reversal", label: t("原核销冲销流水号"), value: part.reversalId ?? "—", wide: true }
      ]} /> : undefined} columns={[
        { title: t("资金发生月"), render: (_, part) => cashDate(line, asset, part, "current") },
        { title: t("登记月份"), render: (_, part) => cashDate(line, asset, part, "recorded") },
        { title: t("资金来源"), render: (_, part) => t(accountingMetrics[part.metric]) },
        { title: t("已确认归属"), render: (_, part) => money(part.amount) },
        { title: t("原资金流水号"), render: (_, part) => originalFunding(part.eventId) },
        { title: t("现金归属记录号"), render: (_, part) => part.allocationId ?? "—" },
        { title: t("原核销冲销流水号"), render: (_, part) => part.reversalId ?? "—" }
      ]} /> : asset.cash && asset.cashEntries == null && <Alert type="warning" title={t(issues.cash_timing_unknown)} />)}
  </RecordDetailStack>;
  const assets = (line: AssetAccountingLine) => <Table rowKey="assetId" dataSource={line.assets} pagination={false} scroll={{ x: "max-content" }}
    compactRow={compact ? asset => <RecordDetailStack>
      <RecordFacts items={[
        { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={asset} />, wide: true },
        { key: "amount", label: t("已确认归属"), value: money(asset.amount) },
        { key: "collected", label: t("实收归属"), value: cashValue(line, asset.cash?.collected) },
        { key: "refunded", label: t("实退归属"), value: cashValue(line, asset.cash?.refunded) },
        { key: "voided", label: t("核销冲销归属"), value: cashValue(line, asset.cash?.voided) },
        { key: "net", label: t("净实收归属"), value: cashValue(line, asset.cash?.net) }
      ]} />
      {hasDetails(line, asset) && <RecordDisclosure title={t("归属明细")}>{assetDetails(line, asset)}</RecordDisclosure>}
    </RecordDetailStack> : undefined} columns={[
      { title: t("资产或批次"), render: (_, asset) => <RentAssetLink asset={asset} /> },
      { title: t("已确认归属"), render: (_, asset) => money(asset.amount) },
      { title: t("实收归属"), render: (_, asset) => cashValue(line, asset.cash?.collected) },
      { title: t("实退归属"), render: (_, asset) => cashValue(line, asset.cash?.refunded) },
      { title: t("核销冲销归属"), render: (_, asset) => cashValue(line, asset.cash?.voided) },
      { title: t("净实收归属"), render: (_, asset) => cashValue(line, asset.cash?.net) }
    ]} expandable={compact ? undefined : { rowExpandable: asset => hasDetails(line, asset), expandedRowRender: asset => assetDetails(line, asset) }} />;
  const lines = <Table<AssetAccountingLine> rowKey={accountingLineKey} dataSource={snapshot.lines} pagination={{ pageSize: 10 }}
    toolbarAction={toggle} scroll={{ x: "max-content" }} compactRow={compact ? line => <RecordDetailStack>
      <RecordFacts items={[
        { key: "source", label: t("租金来源"), value: source(line), wide: true },
        { key: "quoteLine", label: t("报价行"), value: line.quoteLine },
        { key: "orderLine", label: t("原关联订单行"), value: line.orderLineId, wide: true },
        { key: "period", label: t("原计租区间"), value: at(line.feeStartAt) + " — " + at(line.feeEndAt), wide: true },
        { key: "recorded", label: t("登记月份"), value: line.recordedMonth + " · " + at(line.recordedAt), wide: true },
        { key: "amount", label: t("确认租金金额"), value: money(line.amount) }
      ]} />
      {line.assets.length > 0 && assets(line)}
    </RecordDetailStack> : undefined} columns={[
      { title: t("租金来源"), render: (_, row) => source(row) },
      { title: t("报价行"), dataIndex: "quoteLine" },
      { title: t("原关联订单行"), dataIndex: "orderLineId" },
      { title: t("原计租区间"), render: (_, row) => <>{at(row.feeStartAt)}<br />{at(row.feeEndAt)}</> },
      { title: t("登记月份"), render: (_, row) => <>{row.recordedMonth}<br />{at(row.recordedAt)}</> },
      { title: t("确认租金金额"), render: (_, row) => money(row.amount) }
    ]} expandable={compact ? undefined : { rowExpandable: row => row.assets.length > 0, expandedRowRender: assets }} />;
  const months = (name: string, rows: AssetAccounting["serviceMonths"]) => <Table rowKey="month" dataSource={rows}
    toolbarAction={toggle} pagination={{ pageSize: 12 }} compactRow={compact ? row => <RecordFacts items={[
      { key: "month", label: t(name), value: row.month },
      { key: "amount", label: t("确认租金金额"), value: money(row.amount) }
    ]} /> : undefined} columns={[
      { title: t(name), dataIndex: "month" }, { title: t("确认租金金额"), render: (_, row) => money(row.amount) }
    ]} />;
  const movements = cash && <>
    <Table rowKey="key" pagination={false} toolbarAction={toggle} scroll={{ x: "max-content" }} dataSource={[
      { key: "source", label: t("本单原流水"), ...cash.source }, { key: "assigned", label: t("已确认归属"), ...cash.attributed },
      { key: "remaining", label: t("待归属"), ...cash.unassigned }
    ]} compactRow={compact ? row => <RecordFacts items={[
      { key: "basis", label: t("资金口径"), value: row.label, wide: true },
      { key: "collected", label: t("实收含本单核销"), value: money(row.collected) },
      { key: "refunded", label: t("客户实退"), value: money(row.refunded) },
      { key: "voided", label: t("企业核销冲销"), value: money(row.voided) },
      { key: "net", label: t("净实收"), value: money(row.net) }
    ]} /> : undefined} columns={[
      { title: t("资金口径"), dataIndex: "label" }, { title: t("实收含本单核销"), render: (_, row) => money(row.collected) },
      { title: t("客户实退"), render: (_, row) => money(row.refunded) }, { title: t("企业核销冲销"), render: (_, row) => money(row.voided) },
      { title: t("净实收"), render: (_, row) => money(row.net) }
    ]} />
    <Table rowKey={row => row.kind + ":" + row.eventId} dataSource={cash.movements} pagination={{ pageSize: 10 }} scroll={{ x: "max-content" }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "source", label: t("资金来源"), value: t(movementLabels[row.kind]) },
        { key: "amount", label: t("金额"), value: money(row.amount) },
        { key: "month", label: t("资金发生月"), value: row.month },
        { key: "at", label: t("时间"), value: at(row.at), wide: true },
        { key: "event", label: t("原资金流水号"), value: originalFunding(row.eventId), wide: true }
      ]} /> : undefined} columns={[
      { title: t("资金发生月"), dataIndex: "month" }, { title: t("时间"), render: (_, row) => at(row.at) },
      { title: t("资金来源"), render: (_, row) => t(movementLabels[row.kind]) },
      { title: t("原资金流水号"), render: (_, row) => originalFunding(row.eventId) },
      { title: t("金额"), render: (_, row) => money(row.amount) }
    ]} />
  </>;
  return <div className={styles.stack}>
    <p className={styles.note}>{t("截至")} <time dateTime={snapshot.observedAt}>{at(snapshot.observedAt)}</time>
      {" · "}{t("时区")} <bdi translate="no" dir="ltr" className={styles.timeZone}>{timeZone}</bdi> · {currency}</p>
    {snapshot.issues.length > 0 && <Alert type="warning" title={snapshot.issues.map(key => t(issues[key])).join(" · ")} />}
    {fromPeriod && (located ? <Alert type="info" title={t("原单当前分录")}
      description={<RecordFacts items={[
        { key: "asset", label: t("资产或批次"), value: <RentAssetLink asset={located.asset} /> },
        { key: "line", label: t("报价行"), value: located.line.quoteLine + " · " + source(located.line) },
        { key: "amount", label: t(accountingMetrics[located.part?.metric ?? "rent"]), value: money(located.amount) },
        { key: "period", label: t(located.part ? "资金发生月" : "服务月份"), value: located.part
          ? cashDate(located.line, located.asset, located.part, "current") : rentMonth(located.line, located.asset, located.month, "current") },
        { key: "recorded", label: t("登记月份"), value: located.part ? cashDate(located.line, located.asset, located.part, "recorded")
          : rentMonth(located.line, located.asset, located.month, "recorded") },
        ...(located.part ? [{ key: "event", label: t("原资金流水号"), value: originalFunding(located.part.eventId) }] : []),
        ...(located.part?.allocationId ? [{ key: "allocation", label: t("现金归属记录号"), value: located.part.allocationId }] : []),
        ...(located.part?.reversalId ? [{ key: "reversal", label: t("原核销冲销流水号"), value: located.part.reversalId }] : [])
      ]} />} /> : <Alert type="warning" title={t("当前原单未匹配到该期间分录，请核对原版本和后续调整。")}/>) }
    <RecordFacts items={[
      { key: "original", label: t("原始净租金"), value: money(snapshot.originalNet) },
      { key: "assigned", label: t("原租金已归属"), value: money(snapshot.confirmedOriginal) },
      { key: "pending", label: t("原租金待归属"), value: money(snapshot.pendingOriginal) },
      { key: "changes", label: t("已确认租金调整"), value: money(snapshot.confirmedAdjustments) },
      { key: "confirmed", label: t("确认租金金额"), value: money(snapshot.confirmedRent) }
    ]} />
    {snapshot.pendingLines.length > 0 && <Table rowKey="quoteLine" dataSource={snapshot.pendingLines} pagination={{ pageSize: 10 }}
      compactRow={compact ? row => <RecordFacts items={[
        { key: "line", label: t("报价行"), value: row.quoteLine },
        { key: "amount", label: t("待归属"), value: money(row.amount) },
        { key: "reason", label: t("待核原因"), value: pendingReason(row.quoteLine, row.reason), wide: true }
      ]} /> : undefined} columns={[
      { title: t("报价行"), dataIndex: "quoteLine" }, { title: t("待核原因"), render: (_, row) => pendingReason(row.quoteLine, row.reason) },
      { title: t("待归属"), render: (_, row) => money(row.amount) }
    ]} />}
    <Tabs aria-label={t("订单经营核对")} items={[
      { key: "lines", label: t("资产与批次归属"), children: lines },
      { key: "fees", label: t("其他费用"), children: <Table rowKey="code" dataSource={snapshot.fees} pagination={{ pageSize: 10 }}
        toolbarAction={toggle} scroll={{ x: "max-content" }} compactRow={compact ? row => <RecordFacts items={[
          { key: "source", label: t("费用项"), value: t(detailChargeLabels[row.type] ?? row.type) },
          { key: "amount", label: t("金额"), value: money(row.amount) },
          { key: "code", label: t("原费用行编码"), value: row.code, wide: true },
          { key: "linked", label: t("费用归属"), value: attribution(row) }
        ]} /> : undefined} columns={[
        { title: t("原费用行编码"), dataIndex: "code" }, { title: t("费用项"), render: (_, row) => t(detailChargeLabels[row.type] ?? row.type) },
        { title: t("金额"), render: (_, row) => money(row.amount) },
        { title: t("费用归属"), render: (_, row) => attribution(row) }
      ]} /> },
      ...(snapshot.compensations?.length || snapshot.fees.some(fee => fee.type === "damage") ? [{ key: "compensations",
        label: t("损失与分款"), children: <AssetCompensationDetails rows={snapshot.compensations} timeZone={timeZone}
          funding={renderFundingSource} subject={target => <RentAssetLink asset={{
            assetId: target.kind === "lot" ? "lot:" + target.id : target.id }} />} /> }] : []),
      { key: "service", label: t("服务月份"), children: months("服务月份", snapshot.serviceMonths) },
      { key: "recorded", label: t("登记月份"), children: months("登记月份", snapshot.recordedMonths) },
      { key: "cash", label: t("资金发生月"), children: movements ?? <Alert type="warning" title={t("原资金凭证待核对")} /> }
    ]} />
  </div>;
}
