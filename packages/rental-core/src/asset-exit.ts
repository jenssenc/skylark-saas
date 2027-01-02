/** 资产退出与处置回款。申请使用新 UUID，后续按同一退出单及修订办理。
 * GET asset-exit-sources/:kind/:id、asset-exits、asset-exits/:id。清单与详情可按原接收关联及当时已登记的时点回查。
 * POST asset-exits/:id/commands/:action，GET asset-exits/:id/operations/:operationId?action=...
 * 原收据只证明该次办理结果。实物凭据来自资产历史或库存流水，资金单独按原款核验。
 */
import { z } from "zod";
import { acquisitionMoney, AcquisitionCommandSchema } from "./asset-acquisitions";
import type { RentalAssetTransfer } from "./asset-transfers";
import type { PurchaseHandover, PurchaseReturnEntry } from "./asset-purchase-returns";
import { assetProfileId, ASSET_PROFILE_OWNERS, ASSET_PROFILE_SOURCES } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, type RentalCurrency } from "./contracts";
export { exitPurchaseRefunds, type AssetExitPurchaseRefund } from "./asset-exit-purchase";

export const ASSET_EXIT_TYPES = ["retire", "scrap", "sell", "return_to_owner"] as const;
export const ASSET_EXIT_KINDS = ["asset", "lot"] as const;
export const ASSET_EXIT_STATUSES = ["proposed", "blocked", "checked", "approved", "rejected", "cancelled", "disposed"] as const;
export const ASSET_EXIT_FUND_STATUSES = ["unpaid", "partial", "paid"] as const;
export const ASSET_EXIT_ACTIONS = ["propose", "check", "approve", "reject", "cancel", "dispose", "receive", "reverse", "refund"] as const;
export const ASSET_EXIT_CONFLICTS = ["source_changed", "ownership", "expired", "quantity", "in_use", "reservation",
  "handover", "work_order", "control", "in_transit", "deposit", "composition", "disposition", "exited"] as const;
export type AssetExitType = typeof ASSET_EXIT_TYPES[number];
export type AssetExitKind = typeof ASSET_EXIT_KINDS[number];
export type AssetExitStatus = typeof ASSET_EXIT_STATUSES[number];
export type AssetExitAction = typeof ASSET_EXIT_ACTIONS[number];
export const ASSET_EXIT_MANAGE = "rental-core:asset:exit:manage";
export const ASSET_EXIT_APPROVE = "rental-core:asset:exit:approve";
export const ASSET_EXIT_DISPOSE = "rental-core:asset:exit:dispose";
export const ASSET_EXIT_CASH = "rental-core:asset:exit:cash";
export const ASSET_EXIT_READ_CODES = ["rental-core:asset:exit:view", ASSET_EXIT_MANAGE, ASSET_EXIT_APPROVE,
  ASSET_EXIT_DISPOSE, ASSET_EXIT_CASH] as const;
export const ASSET_EXIT_WRITE_CODES = {
  propose: ASSET_EXIT_MANAGE, check: ASSET_EXIT_MANAGE, cancel: ASSET_EXIT_MANAGE,
  approve: ASSET_EXIT_APPROVE, reject: ASSET_EXIT_APPROVE, dispose: ASSET_EXIT_DISPOSE,
  receive: ASSET_EXIT_CASH, reverse: ASSET_EXIT_CASH, refund: ASSET_EXIT_CASH
} as const satisfies Record<AssetExitAction, string>;

const text = (max: number) => z.string().trim().min(1).max(max);
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)), "时刻或时区偏移无效");
const quantity = z.number().int().min(1).max(10_000_000);
const revision = z.number().int().positive().max(2_000_000_000);
const currency = z.string().refine((value): value is RentalCurrency => RENTAL_CURRENCY_CODES.includes(value as RentalCurrency));
const amount = acquisitionMoney.refine(value => value > 0, "金额必须为正数");
const sale = z.object({ amount, currency, taxBasis: z.enum(["tax_included", "tax_excluded", "exempt"]),
  receivableReference: text(200) }).strict();
const target = z.object({ kind: z.enum(ASSET_EXIT_KINDS), id: assetProfileId, revision, locationId: assetProfileId }).strict();
export const AssetExitFieldsSchema = z.object({
  target, type: z.enum(ASSET_EXIT_TYPES), quantity, recipient: text(200).nullable(), targetLocationId: assetProfileId.nullable(),
  evidenceReference: text(1000), ownerAuthorization: text(1000).nullable(), sale: sale.nullable()
}).strict().superRefine((value, context) => {
  if (value.target.kind === "asset" && value.quantity !== 1)
    context.addIssue({ code: "custom", path: ["quantity"], message: "单件资产只能整件办理" });
  if (value.target.kind === "lot" && !z.string().uuid().safeParse(value.target.id).success)
    context.addIssue({ code: "custom", path: ["target", "id"], message: "经营批次引用无效" });
  if ((value.type === "sell") !== (value.sale !== null))
    context.addIssue({ code: "custom", path: ["sale"], message: "仅出售时必须填写总价、币种、税口径及原应收凭据" });
  if (!value.recipient && (!value.targetLocationId || value.type === "sell" || value.type === "return_to_owner"))
    context.addIssue({ code: "custom", path: ["recipient"], message: "请注明接收方，报损和退役也可指定处置地点" });
});
export type AssetExitFields = z.infer<typeof AssetExitFieldsSchema>;
const command = AcquisitionCommandSchema.extend({ expectedRevision: revision });
const evidence = command.extend({ evidenceReference: text(1000) });
const cash = evidence.extend({ amount, currency, occurredAt: instant, receiptReference: text(200) });
const adjust = cash.extend({ originalReceiptId: z.string().uuid() });
export const ASSET_EXIT_COMMAND_SCHEMAS = {
  propose: command.extend({ expectedRevision: z.literal(0), fields: AssetExitFieldsSchema }),
  check: command, cancel: command, reject: command,
  approve: evidence.extend({ validUntil: instant }),
  dispose: evidence.extend({ handedOverAt: instant, quantity, approvalRevision: revision }),
  // 更正沿撤回原件重新核验。原收款、撤回及重登均保留自己的发生时间、办理人及原操作号。
  receive: cash.extend({ correctsReversalId: z.string().uuid().optional() }), reverse: adjust, refund: adjust
} as const;
export type AssetExitCommand<A extends AssetExitAction = AssetExitAction> = z.infer<typeof ASSET_EXIT_COMMAND_SCHEMAS[A]>;
export const AssetExitReadQuerySchema = z.object({ asOf: instant.optional(), claimId: z.string().uuid().optional() }).strict();
export type AssetExitReadQuery = z.infer<typeof AssetExitReadQuerySchema>;
export const AssetExitListQuerySchema = AssetExitReadQuerySchema.extend({ after: z.string().uuid().optional(), kind: z.enum(ASSET_EXIT_KINDS).optional(),
  targetId: assetProfileId.optional(), locationId: assetProfileId.optional(), status: z.enum(ASSET_EXIT_STATUSES).optional(),
  type: z.enum(ASSET_EXIT_TYPES).optional(), fundStatus: z.enum(ASSET_EXIT_FUND_STATUSES).optional() });
export type AssetExitListQuery = z.infer<typeof AssetExitListQuerySchema>;

export interface AssetExitSource {
  target: AssetExitFields["target"];
  label: string;
  itemGroupId: string;
  unit: string;
  quantity: number;
  exitedQuantity: number;
  /** quantity 为登记原量，exitedQuantity 只计已交接量。拆并后父批次的可办余量归零，份额转入子批次。 */
  remainingQuantity: number;
  requiresOwnerAuthorization: boolean;
  ownerKind: typeof ASSET_PROFILE_OWNERS[number];
  ownerName: string | null;
  /** 申请时原档案或批次的权属凭证。合批保留每一种取得来源，避免把混合权属当作自购。 */
  sourceReference: string | null;
  acquisitionSources: Array<typeof ASSET_PROFILE_SOURCES[number]>;
  currency: RentalCurrency | null;
  effectiveFrom: string;
  timeZone: string;
}
export interface AssetExitConflict {
  code: typeof ASSET_EXIT_CONFLICTS[number];
  /** 无原业务读取权时只说明阻碍类别。 */
  resource: "order" | "work_order" | "control" | "transfer" | "composition" | "disposition" | null;
  sourceId: string | null;
}
export interface AssetExitCashEntry {
  id: string;
  /** 仅表明有权限的办理人已核验原凭证。 */
  verification: "manual_evidence";
  action: "receive" | "reverse" | "refund";
  originalReceiptId: string | null;
  /** 仅更正重登时存在，指向同一单的撤回记录。 */
  correctsReversalId?: string;
  amount: number;
  currency: RentalCurrency;
  receiptReference: string;
  evidenceReference: string;
  occurredAt: string;
  recordedAt: string;
  recordedBy: string;
  revision: number;
  operationId: string;
}
/** 撤回纠正原到账，实际退款归退款发生时刻。更正重登沿撤回关联到原款，登记时间始终保留。 */
export interface AssetExitCashFact extends AssetExitCashEntry {
  effectiveAt: string;
  basisReceipt: Pick<AssetExitCashEntry, "id" | "revision" | "operationId" | "occurredAt"> | null;
}
export interface AssetExitFunds {
  status: typeof ASSET_EXIT_FUND_STATUSES[number];
  received: number;
  reversed: number;
  refunded: number;
  netReceived: number;
  outstanding: number;
  currency: RentalCurrency;
}
export interface AssetExitRecord {
  id: string;
  tenantId: string;
  workspaceId: string;
  revision: number;
  status: AssetExitStatus;
  source: AssetExitSource;
  /** 无处置定价读权时 sale 为空，按 type 识别出售。 */
  fields: AssetExitFields;
  reason: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  recordedBy: string;
  approval: { revision: number; approvedAt: string; approvedBy: string; validUntil: string; evidenceReference: string } | null;
  disposition: { revision: number; handedOverAt: string; quantity: number; evidenceReference: string;
    sourceType: "asset_history" | "stock_ledger"; sourceId: string; recordedAt: string; recordedBy: string } | null;
  /** 仅在实际出售后、有资金读权时返回原款净额与待收。 */
  funds: AssetExitFunds | null;
}
export interface AssetExitEvent {
  action: AssetExitAction; operationId: string; revision: number; status: AssetExitStatus;
  timeZone: string; recordedAt: string; recordedBy: string; reason: string; conflicts: AssetExitConflict[];
}
/** 原采购退回关联。数量均来自已交接的实物，退款凭证沿采购读口单独核权。 */
export interface AssetExitReturnLink extends Pick<PurchaseReturnEntry, "id" | "revision" | "acquisitionRevision" | "operationId" | "recordedAt">,
  Pick<PurchaseHandover, "exitId" | "exitRevision" | "targetId" | "rootId" | "physicalId" | "handedOverAt" | "locationId" | "targetLocationId" | "recipient"> {
  quantity: number;
}
export interface AssetExitPurchaseShare {
  /** 全份额的累计退回、剩余量，以及其中使用本次交接的数量。 */
  returnedQuantity: number; remainingQuantity: number; linkedQuantity: number;
  /** 这笔接收可使用本次交接的上限。多个来源共享交接原件，不能跨来源相加。 */
  availableQuantity: number | null;
  entries: AssetExitReturnLink[];
  /** 只列本次交接的真实候选。各根共同占用同一交接余量，历史版本不提供办理额度。 */
  options: Array<{ rootId: string | null; availableQuantity: number }> | null;
}
export interface AssetExitTransfer extends Pick<RentalAssetTransfer, "id" | "revision" | "fromLocationId" | "toLocationId" | "dispatchedAt"> {
  status: "received" | "returned"; endedAt: string;
}
export interface AssetExitOrigin {
  /** acquisitionRevision 为原接收关联修订，documentRevision 为查询时点的凭证修订。 */
  acquisitionId: string; acquisitionRevision: number; lineId: string; claimId: string;
  documentRevision: number; sourceReference: string; supplierName: string; unit: string | null;
  lineQuantity: number; receivedQuantity: number; claimQuantity: number;
  receiptType: "asset_onboarding" | "stock_receive"; receiptId: string; locationId: string; linkedAt: string;
  /** 原登记或入库时刻独立于关联时刻。单件登记没有数量入库操作号。 */
  receiptRecordedAt: string; receiptOperationId: string | null;
  /** 仅提供原关联至实际交接间可核且获权的单件调拨。返源不在目的店增加接收量。 */
  transfers: AssetExitTransfer[] | null;
  /** 目标所含原接收份额。多来源批次部分退出时，缺少确切份额不能推定从某行退出。 */
  quantityInTarget: number; disposedQuantity: number | null;
  purchase: AssetExitPurchaseShare | null;
}
interface AssetExitObservation {
  /** 指定 asOf 时，按登记时间包含该时点。所有动作仍须回到实时视图办理。 */
  observedAt: string; historical: boolean;
}
export interface AssetExitView extends AssetExitObservation {
  record: AssetExitRecord;
  /** 缺少取得凭证或任一关联对象的读取范围时不提供来源明细。 */
  origins: AssetExitOrigin[] | null;
  /** 全部来源可核时才给整次交接汇总。未关联量还受原接收、逐根余量和已用原件限制。历史版本不提供办理额度。 */
  purchaseHandover: { linkedQuantity: number; unlinkedQuantity: number; availableQuantity: number | null } | null;
  /** record.source 冻结申请当时的份额。交接登记后的余额与查询时的余额分别提供，后续部分退出不改原件。 */
  quantities: {
    remainingAfterHandover: number | null;
    exitedQuantity: number;
    remainingQuantity: number;
  };
  conflicts: AssetExitConflict[];
  history: AssetExitEvent[];
  /** balanceAfter 为本笔登记后整单余额。adjustableAmount 为截至查询时点的原笔剩余。 */
  cash: Array<AssetExitCashFact & { balanceAfter: AssetExitFunds; adjustableAmount?: number }> | null;
  timeZone: string;
}
export interface AssetExitList extends AssetExitObservation { rows: AssetExitRecord[]; after: string | null; nextAfter: string | null; timeZone: string }
export type AssetExitReceipt = { status: "unknown" }
  | { status: "committed"; id: string; action: AssetExitAction; operationId: string; revision: number; exitStatus: AssetExitStatus }
  | { status: "rejected"; id: string; action: AssetExitAction; operationId: string; expectedRevision: number; message: string;
      /** 原时点冲突只留类别。导航对象由退出详情按当前权限重读。 */
      conflictCodes?: AssetExitConflict["code"][] };
