/** 周期租赁只组织原报价、订单和收款来源。试算不占货、不生成债权；到期与失联均不授权重试。 */
import type { RentalPricingUnit } from "./contracts";
import type { RentalOriginalServiceProgress } from "./waitlist";
import type { RentalCycleTermination, RentalCycleTerminationAction } from "./recurring-rental-termination";
export * from "./recurring-rental-termination";

export const CYCLE_VIEW = "rental-core:cycle:view";
export const CYCLE_MANAGE = "rental-core:cycle:manage";
export const CYCLE_BILL = "rental-core:cycle:bill";
export const CYCLE_RECONCILE = "rental-core:cycle:reconcile";
export const CYCLE_CONTACT = "rental-core:cycle:contact";

export type RentalCycleCadence = { unit: "fixed_days"; days: number }
  | { unit: "calendar_month" | "calendar_quarter" | "monthly_anniversary" | "yearly_anniversary" };
export interface RentalCycleTerms {
  /** 引用已存在的正式报价。客户、地点、起止、单价、营销、券、币种及保障均不从请求接收。 */
  quoteId: string;
  pricing: "installments" | "per_cycle";
  cadence: RentalCycleCadence;
  proration: "actual_days" | "whole_period";
  issueLeadDays: number;
  dueLeadDays: number;
  liability: string;
  termination: string;
  renewal: "manual";
}
export interface RentalCyclePeriod {
  sequence: number;
  startAt: string; endAt: string;
  periodStartAt: string; periodEndAt: string;
  days: number; periodDays: number;
  issueAt: string; dueAt: string;
  amount: number;
  roundingCent: 0 | 1;
}
/** 报价命中的原计价单位与协议账期分开。定价组内没有可信的逐行净额时只列组扣减，不摊造单价。 */
export interface RentalCyclePricingBasis {
  version: "quote-rent-1";
  pricingPlanVersion: string;
  rates: { quoteLine: number; unit: RentalPricingUnit; baseAmount: number; minimumUnits: number;
    gross: number; hourGranularityMinutes?: number }[];
  groups: { quoteLines: number[]; gross: number; marketing: number; membership: number; coupon: number; net: number }[];
  /** 与分期租金分开，均取同一次报价。非租金净额不能再次摊入租金账期。 */
  service: number; fulfillment: number; nonRentDiscount: number; nonRentPayable: number;
}
export interface RentalCyclePlan {
  terms: RentalCycleTerms;
  /** 缺省为本人付款。仅来自原企业报价，既不是企业总账读权，也不是授信成功证明。 */
  enterprisePayer?: { name:string; noticeVersion:string };
  timeZone: string; startAt: string; endAt: string;
  locationId: string; quoteNo: string; expiresAt: string;
  currency: string; taxRate: number;
  lines: { quoteLine: number; itemGroupId: string; quantity: number }[];
  /** 原租金（已含原税口径），各项扣减均限租金部分。不重复扣减，也不把押金作租金。 */
  gross: number; marketing: number; coupon: number; membership: number; rent: number;
  payable: number; deposit: number; preauthorization: number;
  /** 旧版协议无逐行计价快照时保持缺省，不用当前价格补历史。 */
  pricingBasis?: RentalCyclePricingBasis;
  periods: RentalCyclePeriod[];
  /** 报价快照和本次完整试算的共同版本。 */
  planHash: string;
}
export interface RentalCycleDraftInput {
  operationId: string; terms: RentalCycleTerms; planHash: string;
}
export interface RentalCycleVersion {
  agreementId: string; revision: number; planHash: string;
}
export interface RentalCycleConfirmInput extends RentalCycleVersion {
  operationId: string; acceptTerms: true; acceptWholePeriod?: true;
  acceptEnterprisePayer?: true;
}
/** 同一订单的下一段有限承诺。身份、原到期时间、费用与保障均取原单；不能通过续期提交另一份租金。 */
export interface RentalCycleRenewalQuery extends RentalCycleVersion { newEndAt: string }
export interface RentalCycleRenewalInput extends RentalCycleRenewalQuery {
  operationId: string; previewHash: string; acceptTerms: true; acceptWholePeriod?: true;
}
export interface RentalCycleRenewalPreview extends RentalCycleRenewalQuery {
  orderId: string; originalEndAt: string; currency: string; previewHash: string;
  rentalAmount: number; payableAmount: number; depositDelta: number; preAuthDelta: number;
  paymentRequired: boolean; periods: RentalCyclePeriod[];
}
export interface RentalCycleRenewal extends RentalCycleRenewalPreview {
  extensionId: string; confirmedAt: string; effectiveAt?: string;
  /** 仅同一原单下一申请的原收据可证时提供。旧申请的受理结果和计价区间不变。 */
  supersededAt?:string;
  status: "pending_payment" | "effective" | "cancelled" | "expired";
}
export interface RentalCycleIssueInput extends RentalCycleVersion {
  operationId: string; sequence: number;
}
/** 只承接原订单已经生效、租金差额可单独核实的变更。客户不提交金额，不产生第二笔应收或退款。 */
export interface RentalCycleRescheduleQuery extends RentalCycleVersion { quoteId:string; }
/** 以原账单身份逐期列示。null 仅指该版合同已取消这一期，不代表账单或实收不存在。 */
export interface RentalCycleRescheduleBillAdjustment {
  billId:string; sequence:number; issuedRevision:number;
  before:RentalCyclePeriod|null; after:RentalCyclePeriod|null; differenceAmount:number;
}
export interface RentalCycleReschedulePreview extends RentalCycleRescheduleQuery {
  orderId:string; sourceHash:string; expectedUpdatedAt:string;
  originalStartAt:string; originalEndAt:string; startAt:string; endAt:string; currency:string;
  /** 服务端取原新报价有效期与新计划开始时点的较早值；到期须重取原报价/提案。 */
  expiresAt:string;
  /** 两个方向均为本次租金变化。当前待收及超收另按原单资金核对，不能以费用核减申请退款。 */
  payableAmount:number; differenceAmount:number; additionalAmount:number; refundReviewAmount:number;
  periods:RentalCyclePeriod[];
  /** 存在原账时逐笔列出，差额已含在整单差额内，不能二次收费或直接退款。 */
  issuedAdjustments?:RentalCycleRescheduleBillAdjustment[];
  /** 预览不是库存承诺，本人确认时必须在原事务重核。 */
  inventory:"recheck_on_confirm";
}
export interface RentalCycleReschedulePrepareInput extends RentalCycleRescheduleQuery {
  operationId:string; sourceHash:string; reason:string; operatorConfirmed:true;
}
export interface RentalCycleRescheduleInput extends RentalCycleVersion {
  operationId:string; proposalId:string; sourceHash:string; acceptTerms:true;
  acceptWholePeriod?:true; acceptEnterprisePayer?:true;
}
export interface RentalCycleReschedule extends RentalCycleReschedulePreview {
  changeId:string; proposalId:string; appliedAt:string; appliedRevision:number;
}

export interface RentalCycleCorrectInput extends RentalCycleVersion {
  operationId:string; changeId:string; sourceHash:string; confirmed:true;
}
export interface RentalCycleCorrection {
  changeId:string; appliedAt:string; originalRent:number; revisedRent:number;
  periods:{sequence:number;originalAmount:number;amount:number;delta:number}[];
}
/** 已核原变更的追加更正，金额只作用于所列期次，收退仍沿原资金。 */
export interface RentalCycleAppliedCorrection extends RentalCycleCorrection {revision:number;recordedAt:string}
/** 已发生的人工沟通。不接收联系方式、自由文本、应收金额或发送指令。 */
export interface RentalCycleContactInput extends RentalCycleVersion {
  operationId:string; billId:string; reminderId:string;
  channel:"phone"|"in_person";
  outcome:"reached"|"unanswered"|"disputed";
}
export interface RentalCycleContact extends Pick<RentalCycleContactInput,"billId"|"reminderId"|"channel"|"outcome"> {
  revision:number; sequence:number; recordedAt:string; unpaidAtContact:number;
}
/** 本次读取可见的账期提醒。相同事件跨刷新保持同一标识，不代表发信、收款或续约许可。 */
export interface RentalCycleReminder {
  reminderId:string;
  kind:"issue"|"bill_issued"|"payment_due"|"overdue"|"funding_review"|"security_review"|"renewal_review"|"renewal_pending";
  sequence?:number; billId?:string; eventAt?:string;
}
export interface RentalCycleAllocateInput extends RentalCycleVersion {
  operationId: string; billId: string; sourceId: string; sourceHash: string; amount: number;
}
export type RentalCycleCashKind = "payment" | "refund" | "corporate_allocation";
export interface RentalCycleCashSource {
  sourceId: string; sourceHash: string; kind: RentalCycleCashKind; occurredAt: string; amount: number; remaining: number;
  /** 原企业核销被冲销，原分配保留但不能再次使用，不等于向客户退款。 */
  reversedAt?:string;
  /** 仅核销岗的退款来源可见。它是原实收流水号，不是支付渠道交易号。 */
  paymentSourceId?:string;
}
export interface RentalCycleAllocation {
  allocationId: string; sourceId: string; kind: RentalCycleCashKind; allocatedAt: string; amount: number;
  reversedAt?:string;
}
export interface RentalCycleWithdrawInput extends RentalCycleVersion {
  operationId: string; reason: string;
}
export type RentalCycleStatus = "draft" | "withdrawn" | "active";
export interface RentalCycleReceipt extends RentalCycleVersion {
  operationId: string; action: "draft" | "withdraw" | "confirm" | "issue" | "allocate" | "renew" | "contact" | "correct" | "reschedule_prepare" | "reschedule" | RentalCycleTerminationAction;
  noticeRevision?: number;
  changeId?:string;
  proposalId?:string;
  /** 改期收据从原修订补回当时的报价和试算依据，不能用当前提案代替。 */
  quoteId?:string;
  sourceHash?:string;
  state: "committed"; occurredAt: string;
  orderId?: string; sequence?: number; billId?: string; allocationId?: string;
  /** 申请原收据不因后来补款而变化，当前生效状态读协议明细。 */
  extensionId?: string; extensionState?: "pending_payment" | "effective";
}
/** 只有本次原号已封存的业务裁定才是拒绝。revision 是提交版本，observedRevision 是裁定依据；不推进协议。 */
export type RentalCycleRejection = RentalCycleVersion & {
  state: "rejected"; operationId: string; occurredAt: string; observedRevision: number; retryable: false;
} & ({action:"confirm"; reason:"supply_not_approved" | "qualification_not_approved"} |
  {action:"contact"; reason:"revision_changed"|"bill_settled"|"already_contacted"; billId:string} |
  {action:"reschedule_prepare"; reason:"revision_changed"|"recheck_failed"; orderId:string; quoteId:string; sourceHash:string} |
  {action:"reschedule"; reason:"revision_changed"|"recheck_failed"; orderId:string; proposalId:string; sourceHash:string} |
  {action:"termination_notice"; reason:"revision_changed"|"recheck_failed"; orderId:string} |
  {action:"termination_withdraw"; reason:"revision_changed"|"recheck_failed"; orderId:string; noticeRevision:number} |
  {action:"termination_record"; reason:"revision_changed"|"recheck_failed"; orderId:string; noticeRevision:number; sourceHash:string});
export type RentalCycleOriginal = RentalCycleReceipt | RentalCycleRejection | { state: "unknown"; operationId: string; retryable: false };
export interface RentalCycleListQuery {
  page?: number; pageSize?: number; status?: RentalCycleStatus; locationId?: string;
}
export interface RentalCycleSummary extends RentalCycleVersion {
  status: RentalCycleStatus; createdAt: string; quoteId: string; locationId: string;
  startAt: string; endAt: string; currency: string; rent: number;
  orderId?: string;
}
export interface RentalCyclePage { items: RentalCycleSummary[]; page: number; pageSize: number; total: number }
export interface RentalCycleBillCursor { dueAt:string; billId:string }
export interface RentalCycleBillQuery {
  /** 应付区间左闭右开，依原协议日界生成的应付瞬间比较。 */
  dueFrom?:string; dueBefore?:string; agreementId?:string; locationId?:string;
  collection?:RentalCycleBill["collection"]; overdue?:boolean;
  after?: RentalCycleBillCursor;
}
export interface RentalStaffCycleBillQuery extends RentalCycleBillQuery { customerId?:string }
/** 本空间内由同一企业承担合同且实际付款的原单。只交付账期金额，不含原使用人、核销流水和经营端操作依据。 */
export interface RentalEnterpriseCycleBillQuery extends Omit<RentalCycleBillQuery,"agreementId"|"locationId"> {
  corporateCustomerId:string; orderId?:string;
}
export interface RentalEnterpriseCycleBillPage {
  corporateCustomerId:string; workspaceId:string; permissionRevision:string; observedAt:string;
  items:Array<Omit<RentalCycleBillItem,"agreementId"|"revision"|"planHash"|"locationId"|"contactReminderId">>;
  next?:RentalCycleBillCursor;
}
export interface RentalCycleBillItem extends RentalCycleVersion, Omit<RentalCycleBill,"allocations"> {
  orderId:string; locationId:string; currency:string; startAt:string; endAt:string;
  review?: RentalCycleAgreement["review"];
}
export interface RentalCycleBillPage {
  observedAt:string; items:RentalCycleBillItem[];
  /** 以已核的最后一项续页。过滤收款状态时空页仍可能有下一段，不能以空页判定没有欠款。 */
  next?: RentalCycleBillCursor;
}
export interface RentalCycleBill {
  billId: string; sequence: number; issuedAt: string; amount: number;
  /** 首次出账修订。旧版未返回时只供查看，不能确认涉及该账单的改期。 */
  issuedRevision?:number;
  /** 提前开单后实际履约截短或整期停开。不能用原账单金额继续催收停止期。 */
  termination?:"cut_short"|"stopped";
  /** 首次出账的金额，旧回包可缺。amount 为追加有效改期差额和更正后的当期金额。 */
  issuedAmount?:number;
  dueAt: string; allocations: RentalCycleAllocation[];
  collected: number | null; refunded: number | null; unpaid: number | null;
  /** 单列企业本单净核销，不并入个人实收。 */
  corporateApplied?:number;
  /** 仅已核超收期返回，不表示已经退款或同意抵扣其他期间。 */
  excess?:number;
  collection: "unknown" | "unpaid" | "partial" | "settled" | "excess";
  overdue: boolean | null;
  /** 只向可登记沟通的岗位返回，入账或撤权后以提交时复核为准。 */
  contactReminderId?:string;
}
/** 仅供核对。原订单线上收款按整单余额处理，不能把某期金额作为支付指令。 */
export interface RentalCycleSettlement {
  /** 仅原单取消、归还待结或已关闭。核减是费用变化，超收是当前账面余额，两者都不是资金已退。
   * 仅在原费用行和原资金可核时给出对应金额。未付和超收按整单列一次，不得按期再累计。 */
  closeout?: {
    payable:number; outstanding:number|null; excess:number|null; feeReviewPending:boolean|null;
    cancelledAt?:string; completedAt?:string;
    /** 原整单归还进入待结的登记时刻。与分批实收、后续财务结算分别核对。 */
    returnRecordedAt?:string;
    cancellation?:{fee:number; unperformedReduction:number};
    /** 原整单提前归还的费用依据，不含换货、服务或承运重算。没有核减行不等于费用结清。 */
    earlyReturn?:{status:"no_adjustment"|"pending"|"approved"|"rejected"|"direct";
      suggestedAmount?:number|null;maximumAmount?:number;reduction?:number;recordedAt?:string}|null;
    /** 仅说明整单早退与协议租金的对账进度。未分配款、原费用核减和已退资金分别读取，不能相互抵销。 */
    returnRent?:{status:"no_reduction"|"awaiting_review"|"correction_pending"|"corrected"|"unverified";
      stoppedPeriods:number[];cutShortPeriod?:number;correctionRevision?:number};
    /** 逐项核对原单。null 表示缺原件；已进入而未出账的期次只是核对入口，不授予新出账权。 */
    checks?: {
      unbilledPeriods:number[]|null;
      returnsPending:boolean|null;
      originalServicesPending:boolean|null;
      usage:"recorded"|"incomplete"|"not_applicable";
      securityPending:boolean|null;
    };
    /** 原报价服务的审核和费用核减，不是退款流水。缺少原执行或裁定依据时为 null，实际收退仍查 transactions。 */
    serviceReviews?:Array<{occurrenceId:string;status:"pending"|"approved"|"rejected";
      reduction?:number;reviewedAt?:string}>|null;
  };
  /** 已出账期的剩余租金、其中已到期、其中已逾期。待核不表示没有欠款。 */
  billedUnpaid: number | null;
  /** 逐期超收之和，与整单超收不可相加。未核清前不给出可催缴的到期合计。 */
  billedExcess?: number | null;
  dueNow: number | null;
  overdue: number | null;
  /** 尚未生效的续租费用增量，已参与原单余额计算。已收未生效时仍可为正，实际待收看 funding.due。 */
  pendingRenewal: number;
  /** 原订单收款口径与本次到期租金的关系，不表示渠道可用或可自动扣款。 */
  basis: "order_balance" | "different_balance" | "none_due" | "review";
  /** 只列真实收退及已经核实的分配。不返回渠道单号、操作键、内部摘要或经办人。 */
  transactions: { kind: RentalCycleCashKind; occurredAt:string; amount:number; reversedAt?:string;
    applied: { sequence:number; amount:number; allocatedAt:string }[] }[];
}
/** 时段经过不代表已经交付。变更的原费用差额和资金实退分开列示。 */
export interface RentalCycleProgress {
  effectiveStartAt?:string;
  effectiveEndAt:string;
  /** 另有原单续租待生效，或待补款与协议申请未能一一对应。不得以此延长账期。 */
  orderRenewalPending?:boolean;
  /** 爽约核对后沿原订单恢复领取的时刻，不是领取或新租期。 */
  pickupResumedAt?:string[];
  /** 原服务逐次列出，不按账期复制，不从预定时段推断已完成。 */
  originalServices?: RentalOriginalServiceProgress;
  /** 原检查读数齐全与账期归属分别核定。旧客户端仍以 incomplete 保留待办。
   * 仅同一期内的完整区间可标期次，跨期或约定期外用量不自动分摊或形成应收。 */
  usage?: {state:"recorded"|"incomplete"|"not_applicable";readingsComplete?:boolean;
    intervals:Array<{orderLineId:string;itemGroupId:string;fieldCode:string;unit:string;
      startAt:string;endAt:string;baseline:number;current:number;delta:number;corrected:boolean;sequence?:number;
      unassignedReason?:"before_term"|"after_term"|"term_boundary"|"cross_period"|"unverified"}>};
  periods:Array<{sequence:number; startAt:string; endAt:string; phase:"future"|"current"|"elapsed";
    /** 仅已生效的续约期关联原申请。金额只在原财务范围显示，指分期计划，不是应付或可退金额。 */
    extensionId?:string;plannedAmount?:number;scheduledAmount?:number;
    /** 相对原整单结束登记。保留提前出账的原件，截短和停止均不自动冲账。 */
    termination?:"cut_short"|"stopped";
    issue:"issued"|"scheduled"|"due"|"review";billId?:string}>;
  /** 按原领取拆分的实物持有段，不是应收或库存释放依据。整单只记归还登记时刻，不能反推客户交回时刻。 */
  possession?:Array<{orderLineId:string;itemGroupId:string;quantity:number;from:string;
    outcome:"in_use"|"exchanged"|"partial_return"|"return_recorded";until?:string;receivedAt?:string;
    firstPeriod?:number;lastPeriod?:number}>;
  changes:Array<{changeId:string;sequence:number;type:"partial_line_cancel"|"service_cancel"|"post_pickup_exchange";
    /** 仅原单财务可见。原换货申请负差不代表已退，实际核准的差额还须核对原费用行。 */
    exchangeAdjustment?:{status:"awaiting_review"|"not_posted"|"unresolved"}
      | {status:"posted";rentalDelta:number;serviceDelta:number;totalDelta:number;recordedAt:string};
    /** 仅原变更与两侧交接、实物入库一致时附带。旧件缺证时不从当前订单行反推。 */
    exchange?:{orderLineId:string;returnedItemGroupId:string;replacementItemGroupId:string;quantity:number;receivedAt:string};
    appliedAt:string;amounts?:{additional:number;refund:number;depositDelta:number;preauthorizationDelta:number}}>;
  changesComplete:boolean;
  /** 分次归还不重复领取，同日换出、换入也分列。无原件时不能从空列表推断已经交清。 */
  handovers:{pickups:Array<{orderLineId:string;itemGroupId?:string;quantity:number;pendingReturnQuantity?:number;pickedUpAt:string}>;
    consumptions?:Array<{orderLineId:string;itemGroupId:string;quantity:number}>;
    returns:Array<{orderLineId:string;itemGroupId?:string;quantity:number;returnedAt:string}>;
    warehouseReceipts:Array<{itemGroupId:string;quantity:number;receivedAt:string}>;evidenceComplete:boolean};
}
export interface RentalCycleAgreement extends RentalCycleSummary {
  termination?: RentalCycleTermination;
  /** 只有已核原变更才进入有效排期；原 plan 保留初始签约快照。 */
  reschedules?:RentalCycleReschedule[];
  rescheduleProposal?:{proposalId:string;preparedRevision:number;preparedAt:string;reason:string;preview:RentalCycleReschedulePreview};
  correction?:RentalCycleAppliedCorrection;
  /** 按修订保留各次更正。correction 继续投影最近一笔，兼容既有客户端。 */
  corrections?:RentalCycleAppliedCorrection[];
  pendingCorrection?:RentalCycleCorrection & {sourceHash:string};
  plan: RentalCyclePlan; observedAt: string;
  confirmedAt?: string; orderStatus?: string;
  bills: RentalCycleBill[];
  /** 手动续约沿原订单追加；只有 effective 的独立服务区间进入出账计划。 */
  renewals?: RentalCycleRenewal[];
  progress?:RentalCycleProgress;
  settlement?: RentalCycleSettlement;
  /** 仅限受权的跟进岗位，非短信发送记录或已付款证明。 */
  contacts?: RentalCycleContact[];
  reminders?: RentalCycleReminder[];
  /** 仅原单范围内的真实资金投影。未完成核对时不展示推测的本期付款入口。 */
  funding?: { collected: number; refunded: number; due: number; depositHeld: number; preauthorizationHeld: number;
    /** 在租或待领取的原单超收，包含未生效续约的占款影响。与各期超收不相加，关单沿 closeout 核对。 */
    excess?: number | null;
    corporatePaid?:number; unallocatedCorporate?:number;
    pending: boolean; unallocated: number; unallocatedRefund: number;
    /** 原约定见 plan。取消、爽约和关单后不再补收；归还待结仍沿原结算核对保障是否曾足额。
     * 实际持有、已退款和已释放分别沿原账；不能因履约结束推断资金已退或渠道已解冻。 */
    security?: { depositRequired: number; depositDue: number; preauthorizationRequired: number; captured: number;
      depositRefunded?:number; preauthorizationReleased?:number;
      pendingExtensionDeposit: number; pendingExtensionPreauthorization: number } };
  /** 仅受权核销人员可见，客户不可取得待分配流水。 */
  sources?: RentalCycleCashSource[];
  nextIssue?: number;
  review?: "original_changed" | "original_cancelled" | "funding_pending" | "allocation_pending";
}
