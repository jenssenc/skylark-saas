/** 缺货成交。查货不登记、不锁货。候选只定位完整方案，必须经本人重新报价、确认并走原建单。 */
import type { ClientCreateQuoteRequest } from "./client-contracts";
import type { WaitlistModelAnalysis, WaitlistSalePlan, WaitlistTradeGroup } from "./waitlist-operating-insight";
export type * from "./waitlist-operating-insight";
import type { RentalCurrency, RentalFulfillmentMode, RentalPricingUnit, RentalQuoteServiceSnapshot, RentalServiceExecutionStatus, RentalWaitlistPolicy } from "./contracts";

export const WAITLIST_VIEW = "rental-core:waitlist:view";
export const WAITLIST_MANAGE = "rental-core:waitlist:manage";
export const WAITLIST_NOTIFY = "rental-core:waitlist:notify";
export const WAITLIST_ANALYZE = "rental-core:waitlist:analyze";
export const WAITLIST_STATUSES = ["active", "paused", "cancelled", "expired", "converted"] as const;
export type WaitlistStatus = typeof WAITLIST_STATUSES[number];
export interface WaitlistLine {
  lineId: string; itemGroupId: string; quantity: number;
  /** 附件也是必需行，指向同清单的主行；数量为实际总量。 */
  parentLineId?: string; pricingGroupId?: string; pricingUnit?: RentalPricingUnit; usageQuantity?: number;
  /** 不选即准确型号；列入备选仍需原兼容证据。 */
  alternativeItemGroupIds?: string[];
  requirements?: Record<string, string>;
}
export interface WaitlistDemand {
  lines: WaitlistLine[]; startAt: string; endAt: string; timeZone: string;
  earliestStartAt?: string; latestStartAt?: string;
  fulfillmentMode: RentalFulfillmentMode; fulfillmentLocationId: string; returnLocationId?: string;
  alternativeLocations?: Array<{ fulfillmentLocationId: string; returnLocationId?: string; fulfillmentMode: RentalFulfillmentMode }>;
  deliveryAddressId?: string;
  /** 新办理沿原报价约束：每个 serviceId 仅一行，多份用 quantity；不同时地不自动合并。历史原件仍按原值读取。 */
  services?: ClientCreateQuoteRequest["services"];
  budget?: { amount: number; currency: RentalCurrency };
}
export interface WaitlistConsent { sms: boolean; intervalHours?: number }
export interface WaitlistFields { demand: WaitlistDemand; expiresAt?: string; consent?: WaitlistConsent }
export interface WaitlistCandidate {
  candidateId: string; kind: "original" | "reschedule" | "location" | "substitute";
  observedAt: string; expiresAt: string; request: ClientCreateQuoteRequest;
  differences: string[]; basis: string[];
  /** 服务端生成并保存的原行到选中型号数量；客户端不能用此字段提交或更换方案。旧候选可缺省。 */
  allocations?: Array<{ lineId: string; itemGroupId: string; quantity: number }>;
  /** 仅投影原试算实际解析的服务数量、时段和地点，保持原服务顺序；不从 request 的缺省值或差异文案反推。
   * 正式选择须与原报价逐项核对；旧件缺省保留缺省，客户端不能据此提交或更换服务。 */
  servicePreview?: Array<Pick<RentalQuoteServiceSnapshot,
    "serviceId" | "quantity" | "scheduledStartAt" | "scheduledEndAt" | "serviceLocationId">>;
  /** 只取该候选原试算，不是正式报价。应付、押金、预授权各自独立；旧候选缺省不从文案或当前价格补填。
   * 客户端只提交原候选号，不能提交、覆盖金额；正式选择与原件回读仍沿原报价和收据核对。 */
  pricePreview?: Readonly<Pick<WaitlistQuote,"currency" | "payableAmount" | "depositAmount" | "preAuthAmount">>;
}
/** lineId 兼容旧读口；共用池的缺量只计一次，不能把首行当成完整来源。 */
export interface WaitlistShortage {
  lineId: string; lineIds?: string[]; itemGroupId: string; missingQuantity?: number; reason: string;
  /** 仅取原样查货当时该缺件池可核的恢复限制。旧观察缺省，不能从其他候选或当前库存补写。 */
  recoveryReasons?: string[];
}
/** 原样清单在同次查货中的库存判定，不承诺整单可租、资格通过或已预留。 */
export interface WaitlistInventoryLine {
  lineId: string; itemGroupId: string; quantity: number; unit: string | null;
  status: "satisfied" | "blocked" | "unknown";
}
export interface WaitlistMatch {
  observedAt: string; status: "available" | "shortage" | "unsupported" | "restricted" | "unavailable" | "incomplete";
  complete: boolean; candidates: WaitlistCandidate[]; shortages: WaitlistShortage[]; reasons: string[];
  originalInventory?: WaitlistInventoryLine[];
}
export type WaitlistTarget = { intentId: string; expectedRevision: number };
export type WaitlistSearch = WaitlistTarget | { demand: WaitlistDemand };
export interface WaitlistQuoteInput {
  operationId: string; source: WaitlistSearch; candidateId: string; observedAt: string; confirmed: true;
}
export interface WaitlistQuote {
  quoteId: string; expiresAt: string; currency: RentalCurrency; payableAmount: number;
  depositAmount: number; receivableAmount: number; preAuthAmount: number;
  /** 本次应付减原样正式报价（含零差）。新比较须同来源、税率及币种，且原报价/候选/意向的最早办理截止未到；
   * 最近原价同毫秒有歧义或缺原件时两字段均缺省，只列新报价，不退选更旧价格。历史原键只核所存比较号与差额。 */
  difference?: number; comparedQuoteId?: string;
}
export interface WaitlistOrderInput { operationId: string; quoteId: string; quoteOperationId: string; confirmed: true }
/** 本人原选择的只读快照。unconsumed 不代表仍能建单，须按原修订重新核权、供给与正式报价。
 * 同源其他选择已绑定或本次缺证时为 unknown，保留原报价但不附另一订单号，也不授继续办理或重做资格。
 * 原行和整份已选方案各保留原值，不从合报行或差异文案反推逐行替代关系。 */
export type WaitlistQuoteSelection = {
  quoteOperationId: string; orderOperationId?: string; quotedAt: string; demand: WaitlistDemand; candidate: WaitlistCandidate; quote: WaitlistQuote;
  /** 原方案、正式报价与原意向修订的最早办理截止（到点即过期）。不改 quote.expiresAt，历史成功仍可回读。旧版可缺省。 */
  selectionExpiresAt?: string;
  stage: "unconsumed" | "expired" | "consumed" | "unknown"; orderId?: string; associationPending?: true;
} & ({ source: "instant" } | { source: "intent"; intentId: string; revision: number });
/** 只列最初报价上的每次服务。原预留不证明履约，后续续租、换货新增的同名服务不得冲抵本次。 */
export interface RentalOriginalServiceProgress {
  evidenceComplete: boolean;
  items: Array<{
    occurrenceId: string; serviceId: string; serviceLocationId: string; scheduledStartAt: string; scheduledEndAt: string;
    quotedQuantity: number; quantity: number; executionStatus: RentalServiceExecutionStatus;
    /** 取货前有原变更和释放凭据的部分核减。整项取消或执行后终止由 executionStatus 表达。 */
    reductions: Array<{ sequence: number; appliedAt: string; quantity: number }>;
    executedQuantity: number; segments: Array<{ quantity: number; actualEndAt: string }>;
  }>;
}
/** 只取原履约凭据。计划归还、检查登记、实物到店和原归还时间各守原含义，缺原件不互相代填。 */
export interface WaitlistOrderProgress {
  observedAt: string; orderNo: string; status: string; startAt: string; endAt: string;
  /** 同一读快照内原订单的更新时间，用于核对另读的本人订单。旧版缺省，不能用 observedAt 代替。 */
  orderUpdatedAt?: string;
  effectiveEndAt?: string; carrierRentalStartAt?: string; carrierRentalDueAt?: string;
  cancelledAt?: string; completedAt?: string; cancellation?: "payment_timeout" | "cancelled" | "unknown";
  /** itemGroupId 是领取或归还时的实际分配型号。旧件缺省，不以当前订单行的套装或替代型号补填。
   * pendingReturnQuantity 按原分配与本次所有实收拆分核定，缺省表示待核。数量归零不表示已恢复可租或已结算。 */
  pickups: Array<{ batchId: string; sourceAllocationId: string; orderLineId: string; itemGroupId?: string; quantity: number;
    pendingReturnQuantity?: number; pickedUpAt: string; recordedAt: string }>;
  returns: Array<{ allocationId: string; batchId: string; sourceAllocationId: string; orderLineId: string; itemGroupId?: string; quantity: number; returnedAt: string }>;
  /** 只列原分配、预占与出库流水相符的耗材。不属于待还件，也不以出库流水的登记时间代替客户领取。 */
  consumptions?: Array<{allocationId:string;orderLineId:string;itemGroupId:string;quantity:number}>;
  /** 实收商品为本批实际组成件或换出件，未必等于订单行现有商品。只有原预占和分配唯一一致才附关联。 */
  warehouseReceipts: Array<{ receiptId: string; itemGroupId: string; quantity: number; receivedAt: string;
    allocation?: { orderLineId: string; allocationId: string } }>;
  /** 本人原单已生效的撤行。空列表表示已核无撤行，缺省表示旧版或原件待核。 */
  reductions?: WaitlistConversion["reductions"];
  originalServices?: RentalOriginalServiceProgress;
  /** 只说明履约凭据是否完整，不能代替订单状态。超限或旧分配缺凭据时为 false；空数组不证明未取还。 */
  evidenceComplete: boolean;
}
/** 仅原订单及候补均可见时返回来源。本人可再核原选择和履约；员工不因此取得原报价及地址读权。 */
export type WaitlistOrderSource = { orderId: string; kind: WaitlistCandidate["kind"]; observedAt: string;
  /** 原订单已成立，选择或意向投影尚未补齐。即使不可见报价明细，也不重复办理。 */
  associationPending?: true;
  selection?: WaitlistQuoteSelection; selectionUnavailable?: true; progress?: WaitlistOrderProgress } & (
  { source: "instant" } | { source: "intent"; intentId: string; revision: number });
export interface WaitlistCommand { operationId: string; confirmed: true; reason?: string }
export type WaitlistRegister = WaitlistCommand & { fields: WaitlistFields };
export type WaitlistRevise = WaitlistRegister & WaitlistTarget;
export type WaitlistControl = WaitlistCommand & WaitlistTarget & { action: "pause" | "resume" | "cancel" };
/** 由本人发放，可提前撤销。员工只能代办候补，不可代同意、代下单。 */
export interface WaitlistDelegate extends WaitlistCommand { employeeId: string; locationId: string; expiresAt: string }
export interface WaitlistDelegation {
  delegationId: string; employeeId: string; locationId: string; expiresAt: string; state: "active" | "revoked" | "expired";
}
export interface WaitlistDelegated { customerId: string; delegationId: string }
/** 对外只给可解释的机会原因。渠道回执和发送人的权限细节留在原账，不透出供应商消息。 */
export const WAITLIST_NOTICE_REASONS = [
  "not_consented", "contact_unavailable", "contact_changed", "channel_unavailable", "frequency_limited",
  "intent_changed", "opportunity_expired", "supply_lost", "supply_changed", "invalid_source", "notice_unavailable",
  "authority_changed", "permission_unavailable", "channel_failed", "delivery_unknown"
] as const;
export type WaitlistNoticeReason = typeof WAITLIST_NOTICE_REASONS[number];
/** 本次确认时未入队的原预览项。没有发送任务，后续同一机会重新预览也不改写本批结果。 */
export const WAITLIST_OMISSION_REASONS = ["intent_changed", "not_consented", "contact_changed", "contact_unavailable",
  "frequency_limited", "opportunity_expired", "supply_lost", "supply_changed", "earlier_opportunity_pending", "notice_unavailable"] as const;
export type WaitlistBatchOmission = { intentId: string; revision: number; opportunityId: string;
  reason: typeof WAITLIST_OMISSION_REASONS[number] };
export interface WaitlistOpportunity {
  opportunityId: string; revision: number; observedAt: string; expiresAt: string;
  status: "pending" | "queued" | "accepted" | "delivered" | "failed" | "unknown" | "skipped";
  reason?: WaitlistNoticeReason; openedAt?: string; acceptedAt?: string; deliveredAt?: string;
}
/** 仅受权后台读取本修订的通知依据。记录可核不等于未曾通知或当前可发；运输结论只取嵌入的原机会。 */
export interface WaitlistNoticeAssessment {
  revision: number; asOf: string;
  state: "recorded" | "recheck_required" | "unknown";
  /** 只解释原依据；not_consented 表示本修订缺少明确短信同意，不推断客户动机或历史发送结果。 */
  reason?: WaitlistNoticeReason;
  source?: "observation" | "revision" | "opportunity";
  /** 原匹配/派发依据的观察时间，不以查询时间或更晚的修订时间代填。 */
  observedAt?: string;
  /** 同意、暂停等当前修订的原落账时间，只在依据来自该修订时提供。 */
  recordedAt?: string;
  /** 原观察或原任务记录的通知再核下限。到点仍须核当前政策、同意及完整方案；不续机会，不限制本人查货，不授发送权。 */
  recheckNotBefore?: string;
  /** 仅本修订、本轮次可核的原机会。queued/unknown 只查原任务，不因查询重发；历史机会仍在详情履历。 */
  opportunity?: WaitlistOpportunity;
}
/** 一次有原件的整单匹配尝试；observedAt/revision 均取该次观察，失败和未查全也不是原样缺货证明。 */
export type WaitlistMatchObservation = Pick<WaitlistMatch, "observedAt" | "status" | "complete" | "reasons"> & { revision: number };
export interface WaitlistIntent {
  intentId: string; revision: number; status: WaitlistStatus; fields: WaitlistFields;
  createdAt: string; updatedAt: string; queuedAt: string; expiresAt: string;
  source: "personal" | "delegated"; reserved: false;
  /** 最近可核的原样库存/缺件。未知或定向派发复核不清零、不刷新此处原时间；不能用于筛选当前匹配状态。 */
  lastObservation?: Pick<WaitlistMatch, "observedAt" | "status" | "shortages" | "reasons">;
  /** 最近一次整单匹配的真实结果，不含定向通知复核。旧版可缺省；状态筛选使用本字段。 */
  lastMatch?: WaitlistMatchObservation;
  /** 只描述整单观察原件是否可核。observed 包含匹配失败；unknown 含同毫秒冲突及旧记录用途不明。旧版可缺省。 */
  lastMatchState?: "observed" | "not_observed" | "unknown";
  /** 后台原候补/客户范围内的通知依据，个人与员工端缺省；缺省不表示未通知或可以发送。 */
  noticeAssessment?: WaitlistNoticeAssessment;
  orderId?: string; quoteId?: string; customerId?: string;
  /** 原单只读核验状态。observed 才提供当前可读的唯一原单；unknown 包含多份绑定、缺证和订单不可见，
   * 不提供继续办理指向，只核本人原操作号；not_observed 及旧版缺省均不证明未成交或授予重做资格。 */
  orderState?: "observed" | "not_observed" | "unknown";
  /** 已有可核实原单，关联仍待补齐。status/revision 只描述已落账的意向，不能重复下单。 */
  associationPending?: true;
}
/** 原清单修订、通知履历和本人委托均按页读取，默认 20 条，上限 100 条。 */
export interface WaitlistPaging { page?: number; pageSize?: number }
export interface WaitlistDetail extends WaitlistIntent {
  /** 仅本修订可唯一确定的最新正式报价或已转订单实际消费的原报价。
   * 同毫秒歧义、无读权、缺原件或未成交服务行重复时整组报价字段省略，不表示从未报价；未消费不表示可以重提订单。 */
  quoteStage?: "not_quoted" | "unconsumed" | "expired" | "consumed";
  quoteExpiresAt?: string;
  /** 本次选择的最早办理截止，独立于上面的正式报价期限和意向自身期限。旧版或缺证时可缺省。 */
  selectionExpiresAt?: string;
  page: number; pageSize: number; moreHistory: boolean; moreOpportunities: boolean;
  /** queuedAt 取各次原修订。缺历史依据时不以今天的队列或登记时间代填。 */
  history: Array<{ revision: number; action: string; occurredAt: string; queuedAt?: string; source: "personal" | "delegated" | "system" }>;
  opportunities: WaitlistOpportunity[];
}
export interface WaitlistListQuery extends WaitlistPaging {
  status?: WaitlistStatus; locationId?: string; itemGroupId?: string; from?: string; before?: string;
  /** 按最近可核整单匹配状态在分页/计数前筛选。缺证不回退到更早状态，也不取 lastObservation 的缺件状态。 */
  reason?: WaitlistMatch["status"];
}
/** 员工从原客户进入时在服务端分页前收窄；本人接口不接受指定客户。 */
export interface WaitlistStaffListQuery extends WaitlistListQuery { customerId?: string }
export interface WaitlistPage { items: WaitlistIntent[]; page: number; pageSize: number; total: number }
export type WaitlistAction = "register" | "revise" | "pause" | "resume" | "cancel" | "delegate" | "revoke" | "open" | "quote" | "order" | "notify";
export interface WaitlistReceipt {
  state: "committed"; operationId: string; action: WaitlistAction; intentId?: string; revision?: number;
  status?: WaitlistStatus; delegationId?: string; quote?: WaitlistQuote; orderId?: string; duplicate?: boolean;
  /** 意向登记和变更的原修订截止时间（含租户保留上限）。候补不保留库存。 */
  expiresAt?: string; reserved?: false;
  /** 原订单已成功、候补关联尚未补齐。仅沿原单核对，不返回尚未落库的转单修订，不可重新下单。 */
  associationPending?: true;
  batchId?: string; opportunities?: number;
  /** 与实际入队名单分列。旧收据缺省不等于没有跳过项；从未入队的项不能查询渠道回执。 */
  notQueued?: WaitlistBatchOmission[];
  /** 批次提交只确认逐项入队；查同一原号时按当前授权回读各原任务的运输事实。 */
  notices?: Array<WaitlistOpportunity & { intentId: string;
    /** 仅原后台确认人可见。供原通知管理的回执查询定位，不授重发权，不返回渠道凭据。 */
    notificationLogId?: string; receiptQueryable?: boolean }>;
}
/** 仅本人交易已在原账封存的明确拒绝允许回到清单另行选择。未找到收据始终为 unknown。 */
export interface WaitlistRejection {
  state: "rejected"; operationId: string; action: "quote" | "order"; retryable: false;
  reason: "selection_changed" | "order_not_accepted";
}
export type WaitlistOriginal = WaitlistReceipt | WaitlistRejection | { state: "unknown"; operationId: string; retryable: false };
export interface WaitlistPeriod { from: string; before: string; asOf: string; locationId?: string; itemGroupId?: string }
/** 登记期取意向首次登记或当次观察，截止按原成交和后续撤单各自的时间。每行只对应一份正式报价。 */
export interface WaitlistConversionQuery extends WaitlistPaging {
  period: WaitlistPeriod;
  source?: "intent" | "instant";
  intentId?: string;
  stage?: "quoted" | "converted" | "cancelled";
}
export interface WaitlistConversion {
  source: "intent" | "instant";
  intentId?: string; revision?: number;
  observedAt: string; kind: WaitlistCandidate["kind"];
  quoteId: string; quotedAt: string; quoteExpiresAt: string;
  stage: "quoted" | "converted" | "cancelled";
  /** 建单后可先发生撤行或取消，再补候补关联。两个时点分别取原单和原转单记录。 */
  orderId?: string; orderCreatedAt?: string; convertedAt?: string;
  cancelledAt?: string; cancellation?: "payment_timeout" | "cancelled" | "unknown";
  /** 原订单在截止前已生效的部分取消，按序号列出；不把后续减少的件数算成新的成交。 */
  reductions: Array<{ sequence: number; appliedAt: string;
    /** lineId 是原订单行，quantity 是本次撤回量。原型号及原数量只读原变更收据，旧版可缺省。 */
    items: Array<{ lineId: string; quantity: number; itemGroupId?: string; originalQuantity?: number }> }>;
}
export interface WaitlistConversionPage {
  period: WaitlistPeriod; page: number; pageSize: number; total: number; items: WaitlistConversion[];
}
/** 仅在候补、原订单和资产经营权限的交集内返回。金额按原单身份去重，缺件不承载整单金额。 */
export interface WaitlistInsight extends WaitlistModelAnalysis {
  period: WaitlistPeriod;
  timeZone: string;
  groups: WaitlistTradeGroup[];
  demands: Array<{ intentId: string; locationId: string; status: WaitlistStatus; revision: number; requestedAt: string; lastCheckedAt: string | null;
    missingAt: string | null; recoveredAt: string | null; expectedAt: string | null; lines: number;
    /** 仅还原同一排队清单末次缺件观察。无原件不按当前商品补单位，不推定其余行有货。 */
    inventoryAt: string | null; inventoryRevision: number | null; inventoryComplete: boolean | null;
    requestedLines: Array<WaitlistInventoryLine & { parentLineId?: string }>;
    /** 恢复依据只来自此池的原样观察。备选方案或当前占用不补历史。 */
    inventoryPools: Array<{ itemGroupId: string; lineIds: string[]; missingQuantity: number | null; recoveryReasons?: string[] }>;
    /** 同一库存池仅列一次。原数量为首次缺件量，恢复取末次缺件后首次观察到的原样整单。 */
    shortages: Array<WaitlistShortage & { firstMissingAt: string; lastMissingAt: string;
      lastMissingQuantity: number | null; recoveredAt: string | null }> }>;
  trades: Array<{ source: "instant" | "intent"; intentId: string | null; quoteId: string; kind: WaitlistCandidate["kind"];
    plan: WaitlistSalePlan; quoted: number; currency: RentalCurrency; taxRate: number; orderId: string | null; ordered: number | null;
    /** 已转单时，空数组为截至时点无撤行，null 为变更依据待核。未转单不适用。 */
    reductions: WaitlistConversion["reductions"] | null;
    cancelled: boolean; gaps: string[]; assets: Array<{ assetId: string; month: string; rent: number }>;
    /** 原订单每个经营对象只列一次现金，与跨月租金额分开，时点缺失或不守恒时不提供。 */
    assetCash: Array<{ assetId: string; collected: number; refunded: number; voided: number; net: number }> | null;
    attributedCash: number | null }>;
}
export interface WaitlistStatistics {
  period: WaitlistPeriod; registered: number; converted: number; conversionRate: number | null;
  active: number; paused: number; cancelled: number; expired: number; cancelledOrders: number;
  opportunities: number; accepted: number; delivered: number; opened: number; quotes: number; orders: number;
  instantSearches: number; instantQuotes: number; instantOrders: number; instantCancelledOrders: number;
  shortages: Array<{ itemGroupId: string; intents: number; missingQuantity: number | null;
    /** 本行合计采用的原样库存观察时点范围，不是派发确认时间，不证明整个区间持续缺货。旧版可缺省。 */
    observedFrom?: string; observedThrough?: string }>;
  /** 截止时无可核原样库存观察的有效意向数。其缺量未知，不能将空缺件合计解释为零。旧版可缺省。 */
  shortagesUnobservedIntents?: number;
}
export interface WaitlistBatch extends RentalWaitlistPolicy {
  locationId: string; batchKey: string;
  entries: Array<{ intentId: string; revision: number; eligible: boolean; reason?: string }>;
}
