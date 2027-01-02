/** 经营期间中的原损失说明。应收、实收和合作责任分别保留，金额不重复进入租金或原支出账。 */
import type { InspectionClaimItem, ClaimOrigin } from "./inspection-claims";
import type { AssetPeriodTarget } from "./asset-accounting-period";
import type { InsuranceClaimCustomerFunds, InsuranceClaimPayment } from "./insurance-claim";

export interface AssetCompensationFund {
  eventId: string; originalEventId: string | null;
  instrument: "rental" | "deposit" | "preauthorization";
  action: "receipt" | "capture" | "refund"; currency: string;
  occurredAt: string; recordedAt: string;
  /** 原款总额只属于订单。分款为零表示已核原分款明确排除本损失的份额，未核仍为 null。 */
  orderAmount: number; allocatedAmount: number | null; linkRevision: number | null;
  /** 原款登记与后续归属更正分别保留。撤回全部份额也须改变原来源版本。 */
  linkRecordedAt: string | null; linkVersion: string | null;
  receipt: InsuranceClaimCustomerFunds["events"][number]["receipt"];
  accounting: InsuranceClaimCustomerFunds["events"][number]["accounting"];
  allocations: { revision: number; recordedAt: string; amount: number;
    purpose: "same_loss" | "independent_cost"; contractReference: string }[];
  gaps: string[];
}
export interface AssetCompensationPartner {
  agreementId: string; settlementId: string; lineId: string; revision: number;
  deduction: { sourceId: string; key: string; revision: string };
  amount: number; recordedAt: string; confirmed: boolean; gaps: string[];
  /** 当前责任状态所依赖的最晚原登记。缺省或 null 的旧投影不能证明历史状态。 */
  basisRecordedAt?: string | null;
}
/** 原保险交易只列获权的实际支付和追回。整笔金额属于原保险案，本损失仅消费明确分款份额。 */
export interface AssetCompensationInsuranceFund {
  /** 申请和交易摘要沿首次保存该原款的正式观察，后续核款及分款版本独立保留。 */
  caseId: string; insuranceId: string; requestId: string; policyVersion: string;
  /** 本原款及对应追回所用的保单、核款证据修订，保持与其他原款的后续修订独立。 */
  insuranceRevision: number | null; claimRevision: number | null;
  transactionId: string; originalTransactionId: string | null; transactionVersion: string;
  beneficiary: InsuranceClaimPayment["beneficiary"]; direction: InsuranceClaimPayment["direction"];
  currency: string; transactionAmount: number; allocatedAmount: number | null;
  occurredAt: string; recordedAt: string; verifiedAt: string | null;
  /** 本原款组在当前可见范围内可证明的依据时点。历史或跨案依据不可披露、不可证明时为 null。 */
  basisRecordedAt: string | null; linkRecordedAt: string | null; linkVersion: string | null;
  allocations: { revision: number; recordedAt: string; inspectionRevision: number; amount: number;
    purpose: "same_loss" | "independent_cost"; contractReference: string }[];
  gaps: string[];
}
export interface AssetCompensation {
  orderId: string; source: ClaimOrigin; inspectionRevision: number;
  caseId: string | null; caseRevision: number | null; caseSourceVersion: string;
  target: AssetPeriodTarget | null; allocationId: string | null; quantity: number | null; locationId: string;
  currency: string; incidentAt: string | null; incidentRecordedAt: string | null; incidentNotBefore: string | null;
  discoveredAt: string; recordedAt: string | null;
  /** 原审核缺证保持 null，旧期间可以省略。真实零额与尚未裁定分别沿原审核状态。 */
  review?: InspectionClaimItem["review"] | null; reviewedAt?: string | null;
  /** 保留原免赔选择及依据，适用性继续沿原 gaps 核对。 */
  waiver?: InspectionClaimItem["waiver"];
  liability: InspectionClaimItem["liability"]; response: InspectionClaimItem["response"];
  assessed: number | null; approved: number | null; chargeNet: number | null;
  charges: { code: string; amount: number }[];
  /** 原确认与历次冲减按登记时点保留，occurredAt 沿已核事故时点，未知不能补为发现日。 */
  changes: { key: string; amount: number; occurredAt: string | null; recordedAt: string }[];
  funds: AssetCompensationFund[];
  /** null 表示保险原件未核或当前不可读，空数组表示已核范围没有相应交易，旧期间可省略。 */
  insuranceFunds?: AssetCompensationInsuranceFund[] | null;
  /** null 表示原合作责任不可核或未读取，空数组表示已核可见来源没有明确责任关联。 */
  partner: AssetCompensationPartner[] | null;
  gaps: string[]; sourceVersion: string;
}
