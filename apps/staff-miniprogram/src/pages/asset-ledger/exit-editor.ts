/** 原单修订、批准数量、原款余额都随本次打开固定。这里只组装员工命令，不计算可退出量或重算资金。 */
import type { AssetExitAction, AssetExitCommand, AssetExitFields, AssetExitSource, AssetExitType, AssetExitView } from "@rental-os/rental-core/clients/staff";
import { serverNow } from "../../core/clock";
import { newKey } from "../../core/keys";
import { formatMoney } from "../../core/money";
import { zonedToInstant, zoneSupported } from "../../core/time";
import { canPerformExit, canViewExits, type ExitOwner } from "./exit-operation";

export const exitTypes: Record<AssetExitType, string> = { retire: "退役", scrap: "报损", sell: "出售", return_to_owner: "退回所有权人" };
export const exitActions: Record<AssetExitAction, string> = {
  propose: "申请退出", check: "核对冲突", approve: "批准退出", reject: "驳回申请", cancel: "撤销申请", dispose: "登记实际交接",
  receive: "核验收款", reverse: "撤回收款登记", refund: "核验实际退款"
};
export const taxTypes = { tax_included: "含税", tax_excluded: "未税", exempt: "免税" } as const;
const timeLabels: Partial<Record<AssetExitAction, string>> = {
  approve: "批准有效期至", dispose: "实际交接时间", receive: "实际收款时间", reverse: "撤回时间", refund: "实际退款时间"
};
type Payment = NonNullable<AssetExitView["cash"]>[number];
export type ExitEdit = { action: "propose"; source: AssetExitSource } |
  { action: Exclude<AssetExitAction, "propose">; view: AssetExitView; payment?: Payment };

export function mayEdit(edit: ExitEdit, owner: ExitOwner): boolean {
  const { action } = edit;
  if (!owner.current() || !canPerformExit(action)) return false;
  if (edit.action === "propose") {
    const { source } = edit;
    return canViewExits(source.target.kind) && source.remainingQuantity > 0
      && (!owner.context.currentLocationId || owner.context.currentLocationId === source.target.locationId);
  }
  const { view, payment } = edit;
  const { record, conflicts, cash } = view;
  const { status, approval, funds } = record;
  if (view.historical || !canViewExits(record.fields.target.kind)) return false;
  const review = status === "proposed" || status === "checked" || status === "blocked";
  switch (action) {
    case "check": return review;
    case "cancel": return review || status === "approved";
    case "approve": return status === "checked" && !conflicts.length && owner.actorId !== record.createdBy;
    case "reject": return review && owner.actorId !== record.createdBy;
    case "dispose": return status === "approved" && !!approval && approval.revision === record.revision
      && Date.parse(approval.validUntil) > serverNow() && !conflicts.length;
    default:
      if (status !== "disposed" || !cash || !funds || payment && (!cash.includes(payment) || payment.currency !== funds.currency)) return false;
      if (action === "receive") return funds.outstanding > 0 && (!payment || payment.action === "reverse"
        && cash.some(row => row.id === payment.originalReceiptId && row.action === "receive")
        && !cash.some(row => row.correctsReversalId === payment.id));
      return payment?.action === "receive" && payment.adjustableAmount != null
        && payment.adjustableAmount > 0 && payment.adjustableAmount <= payment.amount;
  }
}

export function editorView(edit: ExitEdit, owner: ExitOwner) {
  const { action } = edit;
  const record = edit.action === "propose" ? undefined : edit.view.record;
  const source = edit.action === "propose" ? edit.source : edit.view.record.source;
  const payment = edit.action === "propose" ? undefined : edit.payment;
  const types = (Object.keys(exitTypes) as AssetExitType[]).filter(type => {
    if (type === "sell") return !!source.currency;
    if (type === "return_to_owner") return source.ownerKind === "external" && !!source.ownerName;
    return true;
  }).map(value => ({ value, label: exitTypes[value] }));
  const places = owner.context.locations.filter(row => row.status === "enabled").map(row => ({ value: row.id, label: row.name }));
  const taxChoices = (Object.keys(taxTypes) as Array<keyof typeof taxTypes>).map(value => ({ value, label: taxTypes[value] }));
  const limit = action === "receive" ? record?.funds?.outstanding : payment?.adjustableAmount;
  return {
    action, title: action === "receive" && payment ? "更正收款登记" : exitActions[action],
    target: source.label + " · " + source.target.id, revision: record?.revision ?? source.target.revision,
    zone: edit.action === "propose" ? source.timeZone : edit.view.timeZone,
    timeLabel: timeLabels[action] ?? "", evidence: !["check", "cancel", "reject"].includes(action),
    quantity: (record?.fields.quantity ?? source.remainingQuantity) + " " + source.unit,
    cash: ["receive", "reverse", "refund"].includes(action), currency: record?.funds?.currency ?? source.currency ?? "",
    limit: limit == null ? "" : formatMoney(limit, record?.funds?.currency),
    original: payment ? [payment.receiptReference, formatMoney(payment.amount, payment.currency), payment.id].join(" · ") : "",
    owner: source.ownerName ?? "", needsConsent: source.requiresOwnerAuthorization || source.ownerKind === "external"
      || source.acquisitionSources.some(type => type === "leased" || type === "entrusted"),
    types: [{ value: "", label: "选择退出方式" }, ...types],
    taxChoices: [{ value: "", label: "选择税口径" }, ...taxChoices],
    places: [{ value: "", label: "不指定处置地点" }, ...places]
  };
}

export function emptyDraft() {
  return { type: "" as AssetExitType | "", tax: "" as keyof typeof taxTypes | "", place: "", recipient: "", authorization: "",
    date: "", time: "", second: "", amount: "", reference: "", quantity: "", reason: "", evidence: "" };
}
export type Draft = ReturnType<typeof emptyDraft>;

function required(value: string, name: string, max: number) {
  const text = value.trim();
  if (!text || text.length > max) throw new Error("请核对" + name);
  return text;
}
function paymentAmount(value: string, limit?: number) {
  const amount = Number(value);
  if (!/^\d+(\.\d{1,2})?$/.test(value) || amount <= 0 || amount > 1_000_000_000 || limit != null && amount > limit)
    throw new Error("请核对本次金额、两位小数精度和原凭证余额");
  return amount;
}
function proposal(source: AssetExitSource, editor: ReturnType<typeof editorView>, draft: Draft, evidenceReference: string): AssetExitFields {
  const { type, tax } = draft;
  if (!type || !editor.types.some(row => row.value === type)) throw new Error("请选择适用的退出方式");
  const quantity = Number(draft.quantity);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > source.remainingQuantity || source.target.kind === "asset" && quantity !== 1)
    throw new Error("请按实际剩余量填写正整数，单件只能整件办理");
  const recipient = type === "return_to_owner" ? source.ownerName : draft.recipient.trim() || null;
  if (!editor.places.some(row => row.value === draft.place) || !recipient && (!draft.place || type === "sell" || type === "return_to_owner"))
    throw new Error("请核对接收方及处置地点");
  const ownerAuthorization = type === "return_to_owner" ? null : draft.authorization.trim() || null;
  if (type !== "return_to_owner" && editor.needsConsent && !ownerAuthorization) throw new Error("请填写所有权人授权依据");
  let sale: AssetExitFields["sale"] = null;
  if (type === "sell") {
    if (!source.currency || !tax) throw new Error("请核对出售币种及税口径");
    sale = { amount: paymentAmount(draft.amount), currency: source.currency, taxBasis: tax,
      receivableReference: required(draft.reference, "原应收凭据", 200) };
  }
  return { target: source.target, type, quantity, recipient, targetLocationId: draft.place || null, ownerAuthorization, evidenceReference, sale };
}

/** 转交前再次核对仍有权的原预览。日期必须由经办人选择，不将设备时间当作发生依据。 */
export function makeExitCommand(edit: ExitEdit, owner: ExitOwner, draft: Draft): AssetExitCommand {
  if (!mayEdit(edit, owner)) throw new Error("办理条件已变化，请重新核对原件");
  const editor = editorView(edit, owner);
  const reason = required(draft.reason, "办理原因", 500);
  const evidenceReference = editor.evidence ? required(draft.evidence, "核对依据", 1000) : "";
  const shared = { operationId: newKey("exit"), reason, confirmed: true as const };
  if (edit.action === "propose") return { ...shared, expectedRevision: 0, fields: proposal(edit.source, editor, draft, evidenceReference) };
  const { view, action, payment } = edit;
  const { record } = view;
  owner.checkRecord(record);
  const base = { ...shared, expectedRevision: record.revision };
  if (action === "check" || action === "reject" || action === "cancel") return base;
  if (!zoneSupported(editor.zone)) throw new Error("此设备无法核实营业时区，请回管理后台核对");
  if (draft.second && !/^\d{1,2}$/.test(draft.second) || Number(draft.second) > 59) throw new Error("秒数须为0至59");
  const instant = new Date(Date.parse(zonedToInstant(draft.date, draft.time, editor.zone)) + Number(draft.second) * 1000).toISOString();
  const when = Date.parse(instant);
  if (action === "approve") {
    if (when <= serverNow()) throw new Error("审批有效期必须晚于当前时间");
    return { ...base, evidenceReference, validUntil: instant };
  }
  if (when > serverNow()) throw new Error("请填写实际已发生的时间");
  if (action === "dispose") {
    if (!record.approval || when < Date.parse(record.approval.approvedAt) || Number(draft.quantity) !== record.fields.quantity)
      throw new Error("请按批准的数量及时间核对实际交接");
    return { ...base, evidenceReference, approvalRevision: record.approval.revision, quantity: record.fields.quantity, handedOverAt: instant };
  }
  if (!record.funds || !record.disposition) throw new Error("原交接或收款记录待核");
  const earliest = action === "receive" ? record.disposition.handedOverAt : payment?.occurredAt;
  if (!earliest || when < Date.parse(earliest)) throw new Error("发生时间不得早于实际交接或原收款");
  const receiptReference = required(draft.reference, "资金凭证编号", 200);
  if (view.cash?.some(row => row.receiptReference === receiptReference)) throw new Error("该资金凭证行已登记，请核对原款");
  const limit = action === "receive" ? record.funds.outstanding : payment?.adjustableAmount;
  const cash = { ...base, evidenceReference, receiptReference, occurredAt: instant, currency: record.funds.currency,
    amount: paymentAmount(draft.amount, limit) };
  if (action === "receive") return payment ? { ...cash, correctsReversalId: payment.id } : cash;
  if (!payment) throw new Error("请从原收款进入");
  return { ...cash, originalReceiptId: payment.id };
}

export async function newExitId() {
  if (typeof wx.getRandomValues !== "function") throw new Error("请使用支持安全单号生成的微信版本");
  const { randomValues } = await wx.getRandomValues({ length: 16 });
  const bytes = new Uint8Array(randomValues);
  if (bytes.length !== 16) throw new Error("暂时无法生成退出单号");
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
