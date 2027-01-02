/** 提前终止只登记通知与原交回复核。实物、费用、收退与企业债权各沿原交易办理。 */
import type { RentalCycleProgress, RentalCycleSettlement, RentalCycleVersion } from "./recurring-rental";

export type RentalCycleTerminationAction = "termination_notice" | "termination_withdraw" | "termination_record";
export interface RentalCycleTerminationQuery extends RentalCycleVersion {}
export interface RentalCycleTerminationNoticeInput extends RentalCycleVersion {
  operationId: string; requestedReturnAt: string; reason: string; acceptTerms: true;
}
export interface RentalCycleTerminationWithdrawInput extends RentalCycleVersion {
  operationId: string; noticeRevision: number; reason: string;
}
export interface RentalCycleTerminationRecordInput extends RentalCycleVersion {
  operationId: string; noticeRevision: number; sourceHash: string;
  /** 经办核对冻结的终止条款与原费用，财务待办仍逐项保留。 */
  confirmContractReview: true; acknowledgeOutstanding: true;
}
export interface RentalCycleTerminationNotice {
  revision: number; notifiedAt: string; requestedReturnAt: string; reason: string;
  withdrawn?: { revision: number; recordedAt: string; reason: string };
  recorded?: { revision: number; recordedAt: string; returnRecordedAt: string; sourceHash: string };
}
export interface RentalCycleTermination {
  notices: RentalCycleTerminationNotice[];
}
/** 仅核本单原企业账。授信占用与已登记应收分别列示，缺少原账时保持待核。 */
export type RentalCycleEnterpriseDebt =
  | { status: "not_applicable"; settlement?: "per_order" }
  | { status: "unverified"; settlement?: "credit" }
  | { status: "verified"; settlement: "credit"; receivable: number; reserved: number;
      settlementRecorded: boolean; basisVersion: string };
export interface RentalCycleTerminationReview extends RentalCycleVersion {
  orderId: string; currency: string; observedAt: string; sourceHash: string; basisVersion: string;
  /** 原签约文字只供人工核对，服务端不从文字推导终止费或买断权。 */
  terms: string; mode: "return"; buyout: "not_configured";
  orderStatus: string; scheduledEndAt: string; notice?: RentalCycleTerminationNotice;
  noticeTiming: "before_return" | "after_return" | null;
  returnRecordedAt: string | null; remainingQuantity: number | null;
  handovers: RentalCycleProgress["handovers"];
  usage?: RentalCycleProgress["usage"];
  periods: Array<{ sequence: number; startAt: string; endAt: string;
    phase: "future" | "current" | "elapsed"; termination?: "cut_short" | "stopped"; billId?: string }>;
  /** 本人付款或原单财务可见时才返回。企业使用人不取得企业欠款、现金与保证金。 */
  financial?: { settlement: RentalCycleSettlement;
    charges: Array<{ code: string; type: string; amount: number; recordedAt?: string }>;
    /** 仅在原账已核或不适用企业账期时返回。存量结果可能只有此字段。 */
    enterpriseReceivable?: boolean;
    enterpriseDebt?: RentalCycleEnterpriseDebt; contractCharge: "manual_review" };
  /** 可登记原交回复核，不表示已付、已退款、已释放保障或原订单已关单。 */
  canRecord: boolean;
}
