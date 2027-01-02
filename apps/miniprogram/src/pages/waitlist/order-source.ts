/** 本人订单反查的只读投影。原选择、资金和实际取还分别核对，旧响应缺证时保留待核。 */
import type { ClientOrderView } from "@rental-os/shared";
import { waitlistOrderHandovers, type WaitlistOrderSource, type WaitlistQuoteSelection } from "@rental-os/rental-core/clients/miniprogram";
import { waitlist } from "../../api/waitlist";
import { ApiError } from "../../core/http";
import { fulfillmentLabel } from "../../core/labels";
import { formatMoney } from "../../core/money";
import { compareCandidate } from "./comparison";
import { formatBusinessDateTime } from "../../core/time";

export async function readQuoteSelection(quoteId: string) {
  try { return await waitlist.selection(quoteId); }
  catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}

/** 原单和本人原选择经当前服务重读后，只取原始需求作新草稿依据。 */
export function cancelledSearchDemand(source: WaitlistOrderSource, order: Pick<ClientOrderView, "id" | "status">) {
  const selected = source.selection;
  return source.orderId === order.id && order.status === "cancelled" && source.source === "instant" && selected?.source === "instant"
    && selected.stage === "consumed" && selected.orderId === order.id && !selected.associationPending ? selected.demand : undefined;
}

export function quoteSelectionFacts(selected: WaitlistQuoteSelection, product: (id: string) => string, place: (id: string) => string = id => id) {
  const comparison = compareCandidate(selected.demand, selected.candidate, {
    product, place, at: value => formatBusinessDateTime(value, selected.demand.timeZone), mode: fulfillmentLabel
  });
  const { quote } = selected;
  const money = (value: number) => Number.isFinite(value) ? formatMoney(value, quote.currency) + " " + quote.currency : "待核实";
  return ["当时选择的完整方案 · " + quote.quoteId,
    ...(comparison.prices.length ? comparison.prices.map(row => row.label + " · " + row.value)
      : ["未提供结构化选前试算金额，费用沿原说明及正式重报价核对。"]),
    "候选有效期至 · " + comparison.expires + " · " + comparison.zone,
    "原报价有效至 · " + formatBusinessDateTime(quote.expiresAt, selected.demand.timeZone),
    "原方案办理截止 · " + (selected.selectionExpiresAt && Number.isFinite(Date.parse(selected.selectionExpiresAt))
      ? formatBusinessDateTime(selected.selectionExpiresAt, selected.demand.timeZone) : "待核实"),
    comparison.allocationNote,
    ...comparison.allocations.flatMap(row => [
      row.title + " · 原行 " + row.lineId + " · 原数量 " + row.before + " → 已选型号及数量 " + row.after,
      ...(row.parent ? ["附件所属行 · " + row.parent, "父行已选型号及数量 · " + (row.parentAfter || "待核实")] : [])
    ]),
    ...comparison.quantities.map(row => row.name + " · 原需求 " + row.before + " → 本方案 " + row.after),
    ...comparison.terms.map(row => row.label + " · 原需求 " + row.before + " → 本方案 " + row.after),
    ...comparison.restrictions,
    ...comparison.requirements.map(row => row.title + "\n" + row.text),
    "原选择正式应付 · " + money(quote.payableAmount), "原选择正式押金 · " + money(quote.depositAmount),
    "原选择正式预授权 · " + money(quote.preAuthAmount),
    quote.comparedQuoteId && quote.difference != null && Number.isFinite(quote.difference)
      ? "较原报价 " + quote.comparedQuoteId + " 的应付差额 · " + money(quote.difference) : "原选择可比应付差价待核实",
    comparison.differences, comparison.basis].join("\n");
}

export function orderSourceFacts(source: WaitlistOrderSource, order: ClientOrderView, at: (value: string) => string) {
  if (source.orderId !== order.id) throw new Error("原订单与找货来源不一致");
  const items = new Map(order.lines.map(row => [row.itemGroupId, row.itemGroupName]));
  const progress = waitlistOrderHandovers(source, order);
  const facts: string[] = [];
  // 来源定位和附加履约证据独立核对，旧投影缺证时仍可返回已核实的原候补。
  const time = (value?: string) => value && Number.isFinite(Date.parse(value)) ? at(value) : "待核实";
  if (!progress) facts.push("实际取还与撤单详情待核实。");
  else {
    facts.push("截至时点 · " + at(progress.observedAt));
    facts.push(...progress.pickups.map(row => "实际领取 · " + (row.itemLabel ?? "实际型号待核实") + " × " + row.quantity
      + " · " + at(row.pickedUpAt) + " · 登记于 " + time(row.recordedAt) + "\n原订单行 " + row.orderLineId + " · 原领取批次 " + row.batchId
      + " · 原领取分配 " + row.sourceAllocationId + "\n原件待还数量 · " + (row.pendingReturnQuantity === undefined ? "待核实" : row.pendingReturnQuantity)));
    facts.push(...progress.returns.map(row => "原单实际归还 · " + (row.itemLabel ?? "实际型号待核实") + " × " + row.quantity
      + " · " + at(row.returnedAt) + "\n原订单行 " + row.orderLineId + " · 原归还批次 " + row.batchId + " · 原分配 " + row.allocationId
      + " · 原领取分配 " + row.sourceAllocationId));
    facts.push(...progress.warehouseReceipts.map(row => "仓库实收到店 · " + (row.itemLabel ?? row.itemGroupId) + " × " + row.quantity
      + " · " + at(row.receivedAt) + " · 原接收 " + row.receiptId + "\n" + (row.allocation
        ? "原订单行 " + row.allocation.orderLineId + " · 原分配 " + row.allocation.allocationId
        : "原实收与订单行、分配的关联待核实。")));
    facts.push(...(progress.consumptions ?? []).map(row => "原单耗材出库 · " + (row.itemLabel ?? row.itemGroupId) + " × " + row.quantity
      + "\n原订单行 " + row.orderLineId + " · 原分配 " + row.allocationId));
    if (progress.consumptions?.length) facts.push("耗材出库不计入待还数量，也不代替客户领取凭据。");
    if (progress.pickups.some(row => row.pendingReturnQuantity !== undefined)) facts.push("待还数量归零不代表已恢复可租或已完成结算。");
    if (!progress.evidenceComplete) facts.push("履约依据尚不完整，其余实际取还仍待核实。");
    else if (!progress.pickups.length && !progress.returns.length && !progress.warehouseReceipts.length) facts.push("截至该时点暂无已记录的实际取还。");
    if (progress.carrierRentalStartAt) facts.push("原计租起点 · " + time(progress.carrierRentalStartAt));
    if (progress.carrierRentalDueAt) facts.push("原计租应还 · " + time(progress.carrierRentalDueAt));
    if (order.status === "cancelled") facts.push((progress.cancellation === "payment_timeout" ? "付款超时撤单"
      : progress.cancellation === "cancelled" ? "订单已取消" : "撤单原因待核实") + " · " + (progress.cancelledAt ? time(progress.cancelledAt) : "撤单时刻待核实"));
  }
  const selected = source.selection;
  if (selected?.stage === "consumed" && selected.orderId === order.id
    && (source.source === "instant" ? selected.source === "instant"
      : selected.source === "intent" && selected.intentId === source.intentId && selected.revision === source.revision)) {
    facts.push(quoteSelectionFacts(selected, id => items.get(id) ?? id));
  } else facts.push("原选择快照暂不可读，请按原订单和原报价核对。");
  return facts.join("\n");
}
