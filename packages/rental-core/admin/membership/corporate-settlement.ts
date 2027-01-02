/** 企业原账只在完整财务范围内读取。页面仅定位服务端流水，逐单分配与历史核销归原企业账。 */
import type {
  CustomerCorporateCreditLedgerEntry as Entry,
  CustomerCorporateCreditMaturityReceipt as Maturity,
  CustomerCorporateCreditPaymentReversalReceipt as Reversal,
  RecordCustomerCorporateCreditPaymentRequest,
} from "@rental-os/rental-core";
import { roundMoney } from "@rental-os/rental-core/money";
import { businessInstantValid } from "../business-date";
import type { RentalMembershipSession } from "./page-context";

export function canReadCorporateLedger(session: RentalMembershipSession) {
  const { user, tenant, currentWorkspaceId, hasTenantMembershipPermission, hasPermission } = session;
  return !!(session.authenticated && session.sessionVerified && currentWorkspaceId && tenant?.tenantId
    && user?.id && !user.isSaasAdmin && !user.mustChangePassword && user.tenantId === tenant.tenantId
    && user.dataScope === "all" && user.locationScope?.mode === "all"
    && (hasTenantMembershipPermission("rental-os:corporate:view") || hasTenantMembershipPermission("rental-os:corporate:manage"))
    && (hasPermission("rental-os:corporate:view") || hasPermission("rental-os:corporate:manage"))
    && (hasPermission("rental-os:finance:view") || hasPermission("rental-os:finance:reconcile")));
}

export function canRecordCorporateCredit(session: RentalMembershipSession) {
  return canReadCorporateLedger(session) && session.hasTenantMembershipPermission("rental-os:corporate:manage")
    && session.hasPermission("rental-os:corporate:manage") && session.hasPermission("rental-os:finance:manage");
}

export const ledgerIdentifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,190}$/u;
export function validLedger(rows: Entry[], tenantId: string, customerId: string) {
  return !!tenantId && !!customerId && Array.isArray(rows) && rows.every(row => row?.tenantId === tenantId
    && row.customerId === customerId && typeof row.id === "string" && !!row.id.trim() && !!row.idempotencyKey?.trim()
    && !!row.currency && Number.isFinite(row.amount) && Number.isFinite(row.receivableDelta) && Number.isFinite(row.reservedDelta))
    && new Set(rows.map(row => row.id)).size === rows.length
    && new Set(rows.map(row => row.idempotencyKey)).size === rows.length;
}

export const isDebt = (row: Entry) => (row.entryType === "settle" || row.entryType === "adjust")
  && row.receivableDelta > 0 && !!row.orderId && !!row.workspaceId && row.currency === "CNY" && ledgerIdentifier.test(row.id);

export function ledgerDenied(error: unknown) {
  const issue = error as { response?: { status?: number }; status?: number } | undefined;
  const status = issue?.response?.status ?? issue?.status;
  return status === 401 || status === 403;
}

/** 只识别本次冲销写入明确返回的入账前拒绝。收据冲突、连接中断和原结果为空仍须保留引用。 */
export function reversalRefusal(error: unknown) {
  const response = (error as { response?: { status?: number; data?: { message?: unknown } } })?.response;
  const reason = response?.data?.message;
  if (response?.status !== 409 || typeof reason !== "string") return;
  if ([
    "历史回款缺少逐单空间依据，不能自动冲销", "原回款订单不存在，不能冲销", "原回款来源已变化", "原回款核销依据已变化",
    "原回款订单主体或结算依据不一致", "原订单已终结，须先走受权账务重开流程，不能直接冲销形成未处理债权",
    "原订单存在超收或债权差异，须先核对资金再冲销",
  ].includes(reason)) return reason;
}

export function matchesMaturity(value: Maturity, debt: Entry) {
  return isDebt(debt) && value?.ledgerId === debt.id && value.orderId === debt.orderId && value.currency === debt.currency
    && !!value.recordedBy && !!value.idempotencyKey && !!value.reason?.trim() && !!value.basisRef
    && !!value.recordedAt && businessInstantValid(value.recordedAt) && !!value.dueAt && businessInstantValid(value.dueAt);
}

export function validPaymentAmount(amount: number, receivable: number) {
  return Number.isFinite(amount) && amount > 0 && amount === roundMoney(amount) && amount <= receivable;
}

/** 原回款与逐单核销的关联只取正式收据。已打开的流水可能早于冲销，只与原件核对。 */
export function matchesReversalLedger(value: Reversal, paymentId: string, rows: Entry[]) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const payment = byId.get(paymentId);
  if (payment?.entryType !== "payment" || value?.customerId !== payment.customerId || value.paymentId !== paymentId
    || value.currency !== payment.currency || value.amount !== payment.amount || !(value.amount > 0)
    || !value.reversalId || value.reversalId === paymentId || !value.idempotencyKey || !value.recordedBy
    || !value.basisRef?.trim() || !value.reason?.trim() || !value.recordedAt || !businessInstantValid(value.recordedAt)
    || !Array.isArray(value.allocations) || !value.allocations.length) return false;
  const seen = new Set([paymentId, value.reversalId]);
  for (const leg of value.allocations) {
    const original = byId.get(leg?.allocationId);
    if (original?.entryType !== "payment_allocation" || !leg.orderId || !leg.workspaceId || !leg.reversalId
      || original.customerId !== payment.customerId || original.currency !== payment.currency || original.amount !== leg.amount
      || original.orderId !== leg.orderId || original.workspaceId !== leg.workspaceId
      || seen.has(leg.allocationId) || seen.has(leg.reversalId) || leg.allocationId === leg.reversalId) return false;
    seen.add(leg.allocationId);
    seen.add(leg.reversalId);
  }
  return true;
}

export function originalPayment(rows: Entry[], key: string, input?: RecordCustomerCorporateCreditPaymentRequest) {
  const payment = rows.find(row => row.idempotencyKey === key);
  if (payment?.entryType !== "payment" || payment.workspaceId || payment.orderId || payment.currency !== "CNY"
    || payment.amount <= 0 || !payment.reason?.trim() || payment.receivableDelta !== 0 || payment.reservedDelta !== 0
    || !Number.isFinite(Date.parse(payment.occurredAt))
    || input && (payment.amount !== input.amount || payment.reason !== input.reason || payment.currency !== input.currency)) return;
  return payment;
}
