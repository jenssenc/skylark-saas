/** 线下退款按收款或已核抵扣分别办理。金额上限只用于录入，原笔剩余和在途款由订单事务裁定。 */
import { isAxiosError } from "axios";
import { RENT_CASH_FINANCE_READ, type RentalFundingAmountRequest, type RentalFundingBalance, type RentalFundingEvent, type RentalOrder } from "@rental-os/rental-core";
import { hasOriginalRentalCurrency, roundMoney } from "@rental-os/rental-core/money";
import type { RentalOrderSession } from "./page-context";
import { rentalExcess } from "./orderDetailPresentation";
import { returnOperationHash, type ReturnOperationReference } from "./return-operation-reference";

export type OfflineAccount = "rental" | "deposit";
export type Disposition = NonNullable<ReturnOperationReference["funding"]>;
export type OfflineValues = Omit<Disposition, "action"> & { amount: number; reason: string; confirmed: boolean };
export const validProofId = /^[A-Za-z0-9_.:-]{1,191}$/u;

/** 同步订单附件的读取门槛。凭证是否归属当前订单、空间及授权地点仍由文件服务核对。 */
export function canReadOfflineProof(session: RentalOrderSession) {
  return (session.hasPermission("rental-os:order:view") || session.hasPermission("rental-os:order:offline-payment"))
    && RENT_CASH_FINANCE_READ.some(code => session.hasPermission(code));
}

export function offlineSources(order: RentalOrder, session: RentalOrderSession, balance: RentalFundingBalance, account: OfflineAccount,
  action?: Disposition["action"]) {
  if (balance.orderId !== order.id || balance.balanceBasis !== "real" || order.tenantId !== session.tenant?.tenantId
    || !session.currentWorkspaceId || !hasOriginalRentalCurrency(order.currency, order.currency)) return [];
  const eligible = balance.events.filter(row => row.orderId === order.id && row.tenantId === order.tenantId && row.workspaceId === session.currentWorkspaceId
    && row.instrument === account && row.provider === "offline"
    && !!row.id && validProofId.test(row.id) && row.amount > 0 && Number.isFinite(row.amount) && roundMoney(row.amount) === row.amount);
  const receipts = eligible.filter(row => row.action === "initiate" || row.action === "append");
  if (action !== "capture_refund") return receipts;
  // 退款方式来自原收押。旧版缺少原抵扣关系时，不按时间或相同金额配对。
  return eligible.flatMap(row => {
    const source = row.captureSource;
    if (account !== "deposit" || row.action !== "capture" || !source || !(source.remaining > 0 && source.remaining <= row.amount)
      || !receipts.some(item => item.id === source.depositEventId && item.paymentMethod === source.paymentMethod)) return [];
    return [{ ...row, paymentMethod: source.paymentMethod }];
  });
}

export function dispositionLimit(balance: RentalFundingBalance, account: OfflineAccount, action: Disposition["action"]) {
  if (balance.balanceBasis !== "real") return 0;
  const limit = action === "capture_refund" ? Math.min(balance.deposit.captured, rentalExcess(balance) ?? 0)
    : account === "rental" ? Math.min(rentalExcess(balance) ?? 0, roundMoney(balance.rental.collected - balance.rental.refunded)) : action === "capture"
    ? Math.min(balance.deposit.balance, balance.rental.balance) : balance.deposit.balance;
  return Number.isFinite(limit) && limit > 0 ? limit : 0;
}

export function dispositionInput(instrument: OfflineAccount, action: Disposition["action"], source: RentalFundingEvent,
  values: Pick<OfflineValues, "evidenceFileAssetId" | "amount" | "reason">): Omit<RentalFundingAmountRequest, "idempotencyKey"> {
  const proof = { sourceEventId: source.id, evidenceFileAssetId: values.evidenceFileAssetId.trim() };
  return { instrument, amount: values.amount, reason: values.reason.trim(), paymentMethod: action === "capture" ? undefined : source.paymentMethod,
    ...(instrument === "rental" ? { offlineRentalRefund: proof } : { offlineDeposit: { ...proof, ...(action === "capture_refund" && { refundCapture: true as const }) } }) };
}

/** 只信任本次受权读取的单一实款事件。旧版退押引用只有原键和摘要，沿原键及实款动作核对。 */
export async function sameOfflineReceipt(reference: ReturnOperationReference, row: RentalFundingEvent, session: RentalOrderSession) {
  const { funding, kind, orderId, key } = reference;
  if ((kind !== "deposit" && kind !== "rental") || !row.id || row.idempotencyKey !== key || row.orderId !== orderId
    || row.tenantId !== session.tenant?.tenantId || row.workspaceId !== session.currentWorkspaceId || row.provider !== "offline"
    || row.instrument !== kind || !(row.amount > 0) || !Number.isFinite(row.amount)
    || (row.action !== "refund" && !(kind === "deposit" && (row.action === "capture" || row.action === "capture_refund")))) return false;
  if (!funding) return kind === "deposit" && row.action !== "capture_refund";
  if (row.action !== funding.action || !row.reason?.trim()) return false;
  if (row.action === "capture_refund" && (row.captureReturn?.captureEventId !== funding.sourceEventId
    || row.captureReturn.evidenceHash !== await returnOperationHash([funding.sourceEventId, funding.evidenceFileAssetId]))) return false;
  const proof = { sourceEventId: funding.sourceEventId, evidenceFileAssetId: funding.evidenceFileAssetId };
  const input = { instrument: kind, action: row.action, amount: row.amount, reason: row.reason, paymentMethod: row.paymentMethod,
    ...(kind === "rental" ? { offlineRentalRefund: proof } : { offlineDeposit: { ...proof, ...(row.action === "capture_refund" && { refundCapture: true }) } }) };
  return await returnOperationHash(input) === reference.hash;
}

// 仅对原接口明确拒绝的输入开放纠正。原键冲突、收据不一致和通讯失败仍须查原流水。
const rejected = new Set([
  "原抵扣或收押凭据不完整，请核对原单", "实退金额超过原抵扣尚未退回的份额", "退款不能超过扣除在途退款后的核准应退额", "抵扣实退不能超过本单净抵扣",
  "凭证缺少原文件内容核验结果", "企业资金核销不可用，原资金保持待核对",
  "不能将原收款凭证用作退款或抵扣凭证", "该凭证已关联处置记录，请核对原操作", "处置金额超过所选原实收流水的剩余额度",
  "须提供本订单同空间已完成的线下凭证", "模拟附件不能用于正式空间的资金凭证", "退款方式须与原线下实收方式一致",
  "原订单线下实收流水或币种待核对", "原线下收款登记与实收流水未能核对", "原线下处置与资金流水不一致，请核对原单",
  "退款不能超过扣除在途退款后的核准应退额及原租金实收，企业回款须沿原账务处理", "保证金抵扣不能超过尚未支付的应收费用",
  "该线下收款方式尚未在经营空间设置中启用", "经营空间收款方式配置无效", "经营空间收款设置尚不可用"
]);
export function dispositionRejection(error: unknown) {
  const response = isAxiosError(error) ? error.response : undefined;
  if (!response) return;
  if ([401, 403, 404].includes(response.status)) return "线下处置被拒绝，请重新核对订单、结算与凭证读取权限";
  if ([400, 422].includes(response.status)) return "请核对原实收、凭证编号、金额和原因";
  if (response.status !== 409) return;
  const message = response.data?.message;
  if (typeof message !== "string") return;
  if (rejected.has(message)) return message;
  if (/^(?:refund|capture) 金额 [0-9.]+ 超过当前押金余额 [0-9.]+$/u.test(message)) return "原实收或余额已变化，请刷新并重新核对";
}
