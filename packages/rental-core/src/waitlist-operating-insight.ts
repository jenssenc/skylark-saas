/** 联合经营只在同一次受权观察中比较原履约地点和型号。受影响整单可同时关联多个缺件，金额不能跨行相加。 */
// 原生候补 SDK 沿公开声明消费这些投影，不能将核算引擎和整型分摊编入小程序。
import type { AssetPayback, AssetPeriodTarget, AssetTimeSummary } from "@rental-os/rental-core";
import type { RentalCurrency, RentalFulfillmentMode } from "./contracts";
import type { AssetReportTaxBasis } from "./asset-accounting-tax";
import type { WaitlistPeriod } from "./waitlist";

export interface WaitlistModelKey { locationId: string; itemGroupId: string }
export interface WaitlistInsightQuery extends WaitlistPeriod {
  /** 仅核对原需求或已转单且有逐行换型凭据的地点与型号。导出复读同一预览版本。 */
  compare?: WaitlistModelKey[];
  exportVersion?: string;
}
/** 主类别只用于原候选排序。经营复盘保留同一份原报价上同时发生的所有变化。 */
export type WaitlistPlanChange = "reschedule" | "pickup" | "return" | "fulfillment" | "substitute";
export interface WaitlistSalePlan {
  observedAt: string; sameQueue: boolean;
  originalLocationId: string; locationId: string; originalReturnLocationId: string; returnLocationId: string;
  originalFulfillmentMode: RentalFulfillmentMode; fulfillmentMode: RentalFulfillmentMode;
  changes: WaitlistPlanChange[];
  /** 同一原行部分保留原型号，部分换型。旧原件没有逐行分配时不能推定为整行替代。 */
  splitLineIds: string[] | null;
  originalStartAt: string; originalEndAt: string; startAt: string; endAt: string;
  requested: Array<{ lineId: string; itemGroupId: string; quantity: number }>;
  selected: Array<{ itemGroupId: string; quantity: number }>;
  /** 只读原观察中的拆配份额。不能逐行还原的旧记录留空。 */
  allocations: Array<{ lineId: string; itemGroupId: string; quantity: number }> | null;
  deposit: number;
}
export interface WaitlistModelImpact extends WaitlistModelKey {
  intentIds: string[]; affectedIntentIds: string[]; waitingIntentIds: string[]; affectedQuoteIds: string[];
  registered: number; converted: number; conversionRate: number | null;
  active: number; paused: number; expired: number; cancelled: number;
  /** 未恢复的缺量只采纳仍有效且末次查货明确缺该池的原始数量。 */
  waitingMissingQuantity: number | null; inconclusive: number; recovered: number;
  instantSearches: number; instantShortages: number;
  affectedOrders: number; cancelledOrders: number; cashOrders: number;
  intentOrders: number; instantOrders: number; original: number; substitute: number; reschedule: number; location: number;
  /** 以上四个主类别互斥。下列实际变化按订单分别去重，可重叠。 */
  adopted: Record<WaitlistPlanChange | "split" | "splitUnknown" | "combined", number>;
  /** 受影响的整单归属于原地点和缺件池，不得跨池累加。 */
  tradeGroups: WaitlistTradeGroup[];
}
export interface WaitlistTradeGroup {
  source: "instant" | "intent"; currency: RentalCurrency; taxRate: number; quotes: number; quoted: number;
  orders: number; ordered: number | null; cancelled: number; cancelledAmount: number | null;
  /** 未撤单只看原成交。已核净现金按有归属的原流水单独统计，包括撤单后的实退。 */
  retainedOrders: number; retainedAmount: number | null; cashOrders: number; attributedCash: number | null;
}
export interface WaitlistAssetResult {
  target: AssetPeriodTarget; label: string; currency: RentalCurrency;
  /** 区间内最后一份可核期间。历史批次保留原发生额，期末投入和回本只由后继批次承接。 */
  ledgerMonth: string; restructuredAt: string | null;
  taxBasis: AssetReportTaxBasis;
  rent: number | null; maintenance: number | null; expense: number | null; contribution: number | null;
  netCash: number | null; afterDepreciation: number | null;
  payback: AssetPayback | null; gaps: string[];
}
export interface WaitlistOperatingView extends WaitlistModelKey {
  /** 时间按精确区间核对。贡献沿原月度账，禁止将部分月份整月记入或自行按天分摊。 */
  startAt: string; endAt: string; time: AssetTimeSummary[];
  financeFromMonth: string | null; financeThroughMonth: string | null;
  gaps: string[]; assets: WaitlistAssetResult[];
  totals: Array<Pick<WaitlistAssetResult, "currency" | "taxBasis" | "rent" | "maintenance" | "expense" | "contribution" | "netCash" | "afterDepreciation">
    & { targets: number; incomplete: number; restructured: number; covered: number; uncovered: number;
      paybackPending: number; paybackNotApplicable: number }>;
}
/** 原需求到选定型号的转单数量，不表示实际交付。原金额只按整单展示。 */
export interface WaitlistSubstitution {
  original: WaitlistModelKey; selected: WaitlistModelKey;
  quantity: number; cancelledQuantity: number;
  /** 整单撤销优先。未撤单中因部分取消减少的数量与余量，合并后不能区分原行时均待核。 */
  reducedQuantity: number | null; retainedQuantity: number | null;
  quoteIds: string[]; tradeGroups: WaitlistTradeGroup[];
}
export interface WaitlistModelAnalysis {
  models: WaitlistModelImpact[];
  substitutions: WaitlistSubstitution[];
  unmappedSubstitutionOrders: number;
  /** 全部受影响报价的并集，原报价和原订单各计一次。 */
  affectedGroups: WaitlistTradeGroup[];
  operating: WaitlistOperatingView[];
  businessMonthStart: string;
  previewToken: string;
  canExport: boolean;
}
