/** 订单经营核对只引用已确认租金和本单资金。期间分组不重新计价或发起收退款。 */
import type { RentCashTarget } from "./rent-cash-reconciliation";

export interface AssetAccountingCash {
  collected: number;
  refunded: number;
  voided: number;
  net: number;
}
/** 冲销引用原核销，两笔保留各自的发生时间。 */
export interface AssetCashPortion {
  eventId: string;
  allocationId: string | null;
  reversalId: string | null;
  metric: "received" | "refunded" | "voided";
  occurredAt: string;
  recordedAt: string;
  amount: number;
}
export interface AssetAccountingMonth {
  /** 经营空间日历的 YYYY-MM，跨期原份额按实际计租交集分配。 */
  month: string;
  amount: number;
  weightMillis: number;
  roundingCent: -1 | 0 | 1;
}
export interface AssetAccountingLine {
  quoteLine: number;
  orderLineId: string;
  target?: RentCashTarget;
  /** 仅指已入账的原行核减，无独立现金目标。实退仍从原收付读取。 */
  reductionCode?: string;
  recordedAt: string;
  recordedMonth: string;
  feeStartAt: string;
  feeEndAt: string;
  amount: number;
  assets: {
    assetId: string;
    assetNo: string | null;
    amount: number;
    months: AssetAccountingMonth[];
    /** null 表示没有可证明的归属，不能用本单总回款填充。 */
    cash: AssetAccountingCash | null;
    /** 总额已核但逐笔时间依据不足时仍为 null。 */
    cashEntries: AssetCashPortion[] | null;
  }[];
}
export const ASSET_ACCOUNTING_ISSUES = ["original_missing", "original_conflict", "line_unconfirmed",
  "period_unverified", "cash_unverified", "cash_unassigned", "cash_conflict", "allocation_reversed",
  "fee_unlinked", "cash_timing_unknown"] as const;
export type AssetAccountingIssue = typeof ASSET_ACCOUNTING_ISSUES[number];

/** GET /api/rental/v1/orders/{id}/original-rent-attribution/accounting */
export interface AssetAccounting {
  /** 独立赔偿原件，按原检查和实物定位。旧读口没有本字段时保留未关联语义。 */
  compensations?: import("./asset-accounting-compensation").AssetCompensation[];
  /** 仅订单页显式请求。与经营金额取自同一原订单、同一资金快照。 */
  cashDetail?: import("./confirmed-rent-cash").ConfirmedRentCash;
  orderId: string;
  orderUpdatedAt: string;
  observedAt: string;
  currency: string;
  timeZone: string;
  lines: AssetAccountingLine[];
  /** 独立读取原报价净额，后续换货、续租另列，不把整单应付当成租金。 */
  originalNet: number | null;
  confirmedOriginal: number | null;
  pendingOriginal: number | null;
  confirmedAdjustments: number | null;
  confirmedRent: number | null;
  /** 未确认实际归属的费用行，未分配金额不可猜测。 */
  pendingLines: { quoteLine: number; amount: number | null; reason: string }[];
  /** 其他费用按原来源逐笔列示，linked 只表示存在已确认租金关联，非租金部分不再加总。 */
  fees: { code: string; type: string; amount: number; linked: boolean }[];
  serviceMonths: { month: string; amount: number }[];
  recordedMonths: { month: string; amount: number }[];
  cash: {
    source: AssetAccountingCash;
    attributed: AssetAccountingCash;
    unassigned: AssetAccountingCash;
    /** 核销及冲销按各自发生时间列示。企业总回款不重复计入。 */
    movements: { eventId: string; at: string; month: string; kind: "receipt" | "refund" | "allocation" | "reversal"; amount: number }[];
  } | null;
  issues: AssetAccountingIssue[];
}
