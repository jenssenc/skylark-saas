/** 单件／真实经营批次的经营期间。服务归属、登记、实收实付分开。金额沿原币，空缺不能当零。 */
import { z } from "zod";
import { acquisitionMoney } from "./asset-acquisitions";
import { assetProfileId } from "./asset-operating-profile";
import type { AssetExitFields, AssetExitType } from "./asset-exit";
import { rentOperationId } from "./order-rent-confirmation";
export type { AssetCompensation, AssetCompensationFund, AssetCompensationInsuranceFund, AssetCompensationPartner } from "./asset-accounting-compensation";

export const ASSET_ACCOUNTING_VIEW = "rental-core:asset:profit:view";
export const ASSET_ACCOUNTING_EXPORT = "rental-core:asset:profit:export";
export const ASSET_DEPRECIATION_VIEW = "rental-core:asset:depreciation:view";
export const ASSET_PERIOD_WRITES = {
  policy: "rental-core:asset:period:policy", close: "rental-core:asset:period:close",
  adjust: "rental-core:asset:period:adjust", depreciation: "rental-core:asset:depreciation:manage",
  spend: "rental-core:asset:cost:payment", refund: "rental-core:asset:cost:payment", reverse: "rental-core:asset:cost:payment"
} as const;
export const ASSET_PERIOD_ACTIONS = ["policy", "close", "adjust", "depreciation", "spend", "refund", "reverse"] as const;
export const periodMonth = z.string().regex(/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/u);
export const assetPeriodTarget = z.object({ kind: z.enum(["asset", "lot"]), id: assetProfileId }).strict();
const note = (limit: number) => z.string().trim().min(1).max(limit);
const instant = z.string().datetime({ offset: true });
const ref = z.object({ kind: z.enum(["receipt", "work_order", "transport"]), id: assetProfileId,
  revision: z.number().int().positive(), classification: z.enum(["capital", "expense"]) }).strict();
const shared = z.object({ month: periodMonth, operationId: rentOperationId, previewToken: z.string().regex(/^[a-f0-9]{64}$/u),
  confirmed: z.literal(true), reason: note(500) }).strict();
const payment = shared.extend({ source: ref, occurredAt: instant, amount: acquisitionMoney.refine(n => n > 0),
  reference: note(200), evidence: note(1000) });
export const assetPeriodCommand = z.discriminatedUnion("action", [
  shared.extend({ action: z.literal("policy"), closeEnabled: z.boolean(), allowPartial: z.boolean(), evidence: note(1000) }),
  shared.extend({ action: z.literal("close"), acknowledgePartial: z.boolean() }),
  shared.extend({ action: z.literal("adjust"), adjustmentMonth: periodMonth }),
  shared.extend({ action: z.literal("depreciation"), method: z.literal("straight_line"), startDate: z.string().regex(/^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/u),
    months: z.number().int().min(1).max(600), residual: acquisitionMoney, impairment: acquisitionMoney, evidence: note(1000) }),
  payment.extend({ action: z.literal("spend") }),
  payment.extend({ action: z.literal("refund"), originalId: z.string().uuid() }),
  payment.extend({ action: z.literal("reverse"), originalId: z.string().uuid() })
]);
export type AssetPeriodAction = typeof ASSET_PERIOD_ACTIONS[number];
export type AssetPeriodCommand = z.infer<typeof assetPeriodCommand>;
export type AssetPeriodTarget = z.infer<typeof assetPeriodTarget>;
export type AssetCostReference = z.infer<typeof ref>;
export type AssetPeriodReceipt = { status: "unknown" } | ({ target: AssetPeriodTarget; action: AssetPeriodAction; operationId: string } & (
  { status: "committed"; revision: number; eventId: string } | { status: "rejected"; message: string }));
export interface AssetPeriodCost extends AssetCostReference {
  amount: number; serviceFrom: string; serviceTo: string; recordedAt: string;
  paid: number | null; outstanding: number; taxBasis: "tax_included" | "unspecified";
  /** 已核运输撤销保留原成本引用供原实付退回，金额为已确认撤销后的零额，不生成新费用。 */
  status?: "confirmed" | "reversed";
}
export interface AssetDepreciationPolicy {
  revision: number; startDate: string; months: number; method: "straight_line"; basis: number; residual: number;
  impairment: number; before: number; recordedAt: string; evidence: string; timeZone: string;
  /** 启用本版时计提的在册数量。旧版只允许在尚无退出时登记，沿用登记原量。 */
  quantity?: number;
  /** 整件或整批资本化原额，独立于本版扣除交接份额后的起始净值。 */
  sourceCapital?: number;
}
export interface AssetDepreciation {
  /** 合计含交接时冻结的净值。首次政策前有交接时，退出合计与各期总净值均待核，前向政策只承接在册净值。 */
  policies: AssetDepreciationPolicy[]; expense: number; impairment: number; accumulated: number; bookValue: number | null;
  remainingQuantity: number; remainingBookValue: number; remainingResidual: number; disposedBookValue: number | null;
  schedule: { month: string; days: number; calendarDays: number; quantityDays: number; expense: number; impairment: number;
    bookValue: number | null; revision: number }[];
}
/** 截至所选期末或当前观察时刻的实物交接。售价与账面差额按原价列示，不调税、不计入租金和实收。 */
export interface AssetPeriodHandover {
  exitId: string; revision: number; type: AssetExitType; handedOverAt: string; recordedAt: string;
  quantity: number; remainingQuantity: number; bookValue: number | null; residual: number | null;
  saleAmount: number | null; saleTaxBasis: NonNullable<AssetExitFields["sale"]>["taxBasis"] | null;
  saleDifference: number | null; netReceived: number | null; outstanding: number | null;
}
export const ASSET_PERIOD_METRICS = ["rent", "expense", "capital", "depreciation", "impairment", "received", "refunded", "voided",
  "expensePaid", "capitalPaid", "disposal"] as const;
export type AssetPeriodMetric = typeof ASSET_PERIOD_METRICS[number];
/** 合作结算只投影已确认差额与原实付，不能作为本账再次登记支出的成本凭据。 */
export const ASSET_PERIOD_SOURCES = ["order", "receipt", "work_order", "transport", "depreciation", "disposal", "partner"] as const;
export interface AssetPeriodEntry {
  source: typeof ASSET_PERIOD_SOURCES[number];
  sourceId: string; key: string; revision: string; metric: AssetPeriodMetric;
  amount: number; occurredAt: string; recordedAt: string; month: string; recordedMonth: string;
}
export type AssetPeriodAmounts = Record<AssetPeriodMetric, number | null> & {
  contribution: number | null; afterDepreciation: number | null; netCash: number | null;
};
export interface AssetPayback {
  status: "incomplete" | "not_applicable" | "uncovered" | "covered" | "uncovered_again";
  firstCoveredAt: string | null; investment: number | null; netReturned: number | null; remaining: number | null;
}
export interface AssetPeriodSnapshot {
  version: number; observedAt: string; amounts: AssetPeriodAmounts; entries: AssetPeriodEntry[]; gaps: string[];
  /** 独立于租金和现金合计的逐损失原件，旧关期未冻结此项时省略。 */
  compensations?: import("./asset-accounting-compensation").AssetCompensation[];
}
/** GET /rental/v1/asset-accounting/{kind}/{id}?month=YYYY-MM。导出使用同路径 /export，传 month 与 previewToken。
 * POST 同路径 /commands 传 AssetPeriodCommand。GET /operations/{operationId}?action=... 查本人原收据。 */
export interface AssetPeriodView {
  target: AssetPeriodTarget; label: string; itemGroupId: string; locationId: string; unit: string; quantity: number; currency: string;
  month: string; timeZone: string; startAt: string; endAt: string; observedAt: string; activatedAt: string | null; exitedAt: string | null;
  previewToken: string; revision: number; allowedActions: AssetPeriodAction[]; canExport: boolean;
  policy: { closeEnabled: boolean; allowPartial: boolean; revision: number; timeZone: string } | null;
  costs: AssetPeriodCost[];
  payments: { id: string; action: "spend" | "refund" | "reverse"; originalId: string | null; source: AssetCostReference;
    occurredAt: string; recordedAt: string; amount: number; reference: string; evidence: string;
    /** 仅拆并承接时返回。amount 是当前批次的份额，原付款及其更正始终沿原事件编号读取。 */
    originLotId?: string; originAmount?: number }[];
  handovers: AssetPeriodHandover[]; depreciation: AssetDepreciation | null; payback: AssetPayback;
  /** 当月原版、已入调整、实时预览分别阅读。同一份额只选一个口径。 */
  closed: AssetPeriodSnapshot | null; adjusted: AssetPeriodSnapshot | null; current: AssetPeriodSnapshot;
  adjustments: { month: string; adjustmentMonth: string; revision: number; recordedAt: string; entries: AssetPeriodEntry[] }[];
  recorded: AssetPeriodEntry[]; pendingAdjustment: AssetPeriodEntry[];
  /** 按登记月份列示的赔偿变动，与 current 中的事故服务期间分别消费。 */
  recordedCompensations?: import("./asset-accounting-compensation").AssetCompensation[];
}
