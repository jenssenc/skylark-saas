/** 只把当前员工可查看的退出、交接与资金原件投给视图。已关联退回逐笔展示，整张单只列一次汇总。 */
import type { AssetExitAction, AssetExitConflict, AssetExitPurchaseRefund, AssetExitRecord, AssetExitSource,
  AssetExitStatus, AssetExitView } from "@rental-os/rental-core/clients/staff";
import { formatMoney } from "../../core/money";
import { can } from "../../core/session";
import { splitInstant, zoneSupported } from "../../core/time";
import { canReadExitCash, canReadOrigins, canReadRefunds, type ExitOwner } from "./exit-operation";
import { exitActions, exitTypes, mayEdit, taxTypes } from "./exit-editor";

export const statuses: Record<AssetExitStatus, string> = {
  proposed: "待核对", blocked: "存在冲突", checked: "已核对", approved: "已批准", rejected: "已驳回", cancelled: "已撤销", disposed: "已交接"
};
export const issues: Record<AssetExitConflict["code"], string> = {
  source_changed: "原始来源已变化", ownership: "权属或授权待核", expired: "批准已过期", quantity: "可用数量不足", in_use: "出租中",
  reservation: "存在预占", handover: "交接未完成", work_order: "养护工单", control: "人工管控", in_transit: "调拨在途",
  deposit: "押金待处理", composition: "固定组合", disposition: "归还处置", exited: "已退出"
};
const ownership = { tenant: "本企业", external: "外部所有权人", unknown: "待核" };
const acquisition = { purchased: "自购", entrusted: "托管", leased: "租入", other: "其他", unknown: "待核" };
const paymentState = { paid: "已收齐", partial: "部分收款", unpaid: "未收款" };

function facts(items: Record<string, string | number | null | undefined>) {
  return Object.entries(items).filter(([, value]) => value !== undefined).map(([label, value]) => ({ label, value: value ?? "待核" }));
}
export function instant(value: string, zone: string) {
  if (!Number.isFinite(Date.parse(value))) return "时间待核";
  if (!zoneSupported(zone)) return value;
  const { date, time } = splitInstant(value, zone);
  return date + " " + time + ":" + new Date(value).toISOString().slice(17, 19);
}
function place(owner: ExitOwner, id: string) {
  return owner.context.locations.find(row => row.id === id)?.name ?? id;
}
export function sourceRows(source: AssetExitSource, owner: ExitOwner) {
  const quantity = (value?: number) => value == null ? "待核" : value + " " + source.unit;
  return facts({
    [source.target.kind === "lot" ? "经营批次" : "单件资产"]: source.label, 对象编号: source.target.id,
    档案修订: source.target.revision, 地点: place(owner, source.target.locationId), 登记数量: quantity(source.quantity),
    累计已交接: quantity(source.exitedQuantity), 剩余数量: quantity(source.remainingQuantity),
    权属: source.ownerName || ownership[source.ownerKind], 来源: source.acquisitionSources.map(code => acquisition[code]).join("、"),
    原凭据: source.sourceReference, 生效时间: instant(source.effectiveFrom, source.timeZone) + " · " + source.timeZone
  });
}
export function summary(record: AssetExitRecord, owner: ExitOwner, zone: string) {
  owner.checkRecord(record);
  const { id, status, source, fields, funds } = record;
  return { id, title: source.label, status: statuses[status], tone: status === "blocked" ? "warning" : status === "disposed" ? "success" : "neutral",
    type: exitTypes[fields.type], quantity: fields.quantity + " " + source.unit, location: place(owner, fields.target.locationId),
    time: instant(record.updatedAt, zone), payment: funds && canReadExitCash() ? paymentState[funds.status] : "" };
}

export function presentExit(view: AssetExitView, owner: ExitOwner, focus?: string, cashEntry?: string) {
  const { record, timeZone, historical, quantities, purchaseHandover } = view;
  const head = summary(record, owner, timeZone);
  const { source, fields, approval, disposition, funds } = record;
  const qty = (n?: number | null) => n == null ? "待核" : n + " " + source.unit;
  const at = (value: string) => instant(value, timeZone);
  const actions: Array<Exclude<AssetExitAction, "propose">> = ["check", "approve", "reject", "cancel", "dispose", "receive"];
  const corrections: Array<"refund" | "reverse" | "receive"> = ["refund", "reverse", "receive"];
  const entries = canReadExitCash() && funds ? view.cash : null;
  const cashIndex = new Map(entries?.map(row => [row.id, row]));
  const locatedCash = entries?.filter(row => row.id === cashEntry);
  const origins = canReadOrigins() ? view.origins ?? [] : [];
  const returns = origins.flatMap(origin => origin.purchase?.entries ?? []);
  const located = returns.find(row => row.id === focus && row.exitId === record.id && row.physicalId === disposition?.sourceId
    && row.exitRevision === disposition?.revision && row.targetId === fields.target.id);
  if (focus && !located) throw new Error("当前无法核对这笔实物退回，请重新读取原接收份额");
  return {
    ...head, historical, zone: timeZone, asOf: at(view.observedAt),
    actions: actions.filter(action => mayEdit({ action, view }, owner)).map(action => ({ action, label: exitActions[action] })),
    conflicts: view.conflicts.map((row, index) => ({ key: [row.code, row.resource, row.sourceId, index].join("/"), name: issues[row.code], id: row.sourceId ?? "", resource: row.resource,
      open: !!row.sourceId && (row.resource === "order" && can("rental-os:order:view") || row.resource === "work_order" && can("rental-core:maintenance:view")) })),
    fields: facts({ 退出单号: record.id, 修订: record.revision, 接收方: fields.recipient ?? undefined,
      处置地点: fields.targetLocationId ? place(owner, fields.targetLocationId) : undefined,
      申请原因: record.reason, 申请依据: fields.evidenceReference, 所有权人授权: fields.ownerAuthorization ?? undefined,
      申请人: record.createdBy, 申请时间: at(record.createdAt),
      ...(fields.sale && { 出售总价: formatMoney(fields.sale.amount, fields.sale.currency), 税口径: taxTypes[fields.sale.taxBasis], 原应收凭据: fields.sale.receivableReference }) }),
    source: sourceRows(source, owner),
    handover: facts({
      ...(approval && { 批准人: approval.approvedBy, 批准修订: approval.revision, 批准时间: at(approval.approvedAt), 有效期至: at(approval.validUntil), 批准依据: approval.evidenceReference }),
      ...(disposition && { 实际交接: at(disposition.handedOverAt), 交接数量: qty(disposition.quantity), 本次交接后剩余: qty(quantities?.remainingAfterHandover),
        交接凭据: disposition.evidenceReference, 登记时间: at(disposition.recordedAt), 经办人: disposition.recordedBy,
        [disposition.sourceType === "asset_history" ? "资产历史编号" : "库存流水编号"]: disposition.sourceId }),
      累计已交接: qty(quantities?.exitedQuantity), 截至时点剩余: qty(quantities?.remainingQuantity),
      ...(canReadOrigins() && purchaseHandover && { 本次已关联退回: qty(purchaseHandover.linkedQuantity), 本次未关联: qty(purchaseHandover.unlinkedQuantity) })
    }),
    origins: origins.map(origin => ({ id: origin.claimId, title: origin.sourceReference,
      facts: facts({ 取得凭证: origin.acquisitionId, 凭证行: origin.lineId, 供应方: origin.supplierName, 接收份额编号: origin.claimId,
        原关联修订: origin.acquisitionRevision ?? null, 截至时点凭证修订: origin.documentRevision ?? null,
        原接收数量: origin.claimQuantity + " " + (origin.unit || "单位待核"), 本对象份额: qty(origin.quantityInTarget),
        本次交接归属: disposition ? qty(origin.disposedQuantity) : undefined, 原接收: origin.receiptId, 关联时间: at(origin.linkedAt),
        原接收地点: place(owner, origin.locationId), 原接收登记: origin.receiptRecordedAt ? at(origin.receiptRecordedAt) : null,
        原接收操作号: origin.receiptOperationId ?? (origin.receiptType === "asset_onboarding" ? "单件登记" : null),
        ...(origin.purchase && { 累计退回: qty(origin.purchase.returnedQuantity), 份额内剩余: qty(origin.purchase.remainingQuantity) }) }),
      returns: (origin.purchase?.entries ?? []).map(row => ({ id: row.id, exitId: row.exitId, focused: row.id === located?.id,
        text: [qty(row.quantity), "关联修订 " + row.revision, at(row.recordedAt), row.rootId && "根份额 " + row.rootId].filter(Boolean).join(" · ") })),
      canReadRefunds: !!origin.purchase && canReadRefunds(fields.target.kind)
    })),
    funds: funds && canReadExitCash() ? facts({ 已核收款: formatMoney(funds.received, funds.currency), 已撤回: formatMoney(funds.reversed, funds.currency),
      实际退款: formatMoney(funds.refunded, funds.currency), 净实收: formatMoney(funds.netReceived, funds.currency), 待收: formatMoney(funds.outstanding, funds.currency) }) : [],
    cashEntry: cashEntry ?? "", cashLocated: !!cashEntry && locatedCash?.length === 1,
    cash: entries?.filter(row => !cashEntry || row.id === cashEntry && locatedCash?.length === 1).map(row => {
      const parent = row.originalReceiptId || row.correctsReversalId;
      const effective = row.effectiveAt || (row.action === "reverse" ? row.basisReceipt?.occurredAt : row.occurredAt);
      return { id: row.id, label: row.correctsReversalId ? "更正收款登记" : exitActions[row.action], amount: formatMoney(row.amount, row.currency),
        facts: facts({ 资金记录编号: row.id, 原单修订: row.revision, 凭证编号: row.receiptReference,
          原资金记录: parent || undefined, 原件: parent ? cashIndex.get(parent)?.receiptReference ?? "待核" : undefined,
          ...(row.basisReceipt && { 资金归属依据: row.basisReceipt.id, 依据修订: row.basisReceipt.revision,
            依据原操作号: row.basisReceipt.operationId, 依据发生时间: at(row.basisReceipt.occurredAt) }),
          核对依据: row.evidenceReference, 发生时间: at(row.occurredAt), 资金归属时间: effective ? at(effective) : "待核",
          登记时间: at(row.recordedAt), 经办人: row.recordedBy, 登记后净实收: formatMoney(row.balanceAfter?.netReceived, row.currency),
          本笔未调整余额: row.action === "receive" ? formatMoney(row.adjustableAmount, row.currency) : undefined, 原操作号: row.operationId }),
        actions: corrections.filter(action => mayEdit({ view, action, payment: row }, owner))
          .map(action => ({ action, label: action === "receive" ? "更正收款登记" : exitActions[action] })) };
    }) ?? [],
    events: view.history.map(row => ({ revision: row.revision, label: exitActions[row.action], status: statuses[row.status],
      reason: row.reason, actor: row.recordedBy, operationId: row.operationId, time: at(row.recordedAt), recordedAt: row.recordedAt,
      conflicts: row.conflicts.map(conflict => issues[conflict.code]).join("、") }))
  };
}

export function refundRows(rows: AssetExitPurchaseRefund[], zone: string) {
  return rows.map(({ id, exitId, returnId, refund, recordedAt }) => ({ id, exitId, returnId, facts: facts({
    采购退款: formatMoney(refund.amount, refund.currency), 退款凭证: refund.reference, 原付款: refund.originalReference,
    退款发生: instant(refund.occurredAt, zone), 关联登记: instant(recordedAt, zone), 对应退回: returnId ?? "仅退款"
  }) }));
}
