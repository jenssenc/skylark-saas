/** 合作供给协议引用空间内的原合作主体、取得、实物和退出。金额只在授权结算投影返回。
 * POST partner-agreements/:id/commands 使用同一个原操作号和修订。超时只查 operations/:operationId。
 */
import { z } from "zod";
import { ASSET_PROFILE_OPERATION_PATTERN, assetProfileId } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, RENTAL_FULFILLMENT_MODES, type RentalCurrency } from "./contracts";
import { acquisitionMoney } from "./asset-acquisitions";
import { ASSET_EXIT_TYPES } from "./asset-exit";
import { partnerClaimReferences } from "./partner-claim-reference";
export { partnerClaimReference, partnerClaimReferences, type PartnerClaimReference } from "./partner-claim-reference";

export const PARTNER_VIEW = "rental-core:partner:view";
export const PARTNER_MANAGE = "rental-core:partner:manage";
export const PARTNER_RECEIVE = "rental-core:partner:receive";
export const PARTNER_SETTLE = "rental-core:partner:settle";
export const PARTNER_PAY = "rental-core:partner:pay";
export const PARTNER_EXPORT = "rental-core:partner:export";
export const PARTNER_ACCOUNT = "rental-core:partner:account";
export const PARTNER_ACTIONS = ["draft", "activate", "extend", "receive", "inspect", "recall", "return", "reenter", "terminate",
  "account", "reconcile", "submit", "dispute", "resolve", "confirm", "pay", "reverse_payment"] as const;
export type PartnerAction = typeof PARTNER_ACTIONS[number];
export const PARTNER_WRITE_CODES = {
  draft: PARTNER_MANAGE, activate: PARTNER_MANAGE, extend: PARTNER_MANAGE, recall: PARTNER_MANAGE, terminate: PARTNER_MANAGE,
  receive: PARTNER_RECEIVE, inspect: PARTNER_RECEIVE, return: PARTNER_RECEIVE, reenter: PARTNER_MANAGE, account: PARTNER_ACCOUNT,
  reconcile: PARTNER_SETTLE, submit: PARTNER_SETTLE, dispute: PARTNER_SETTLE, resolve: PARTNER_SETTLE, confirm: PARTNER_SETTLE,
  pay: PARTNER_PAY, reverse_payment: PARTNER_PAY
} as const satisfies Record<PartnerAction, string>;
export const PARTNER_STATUSES = ["draft", "active", "terminated"] as const;
export const PARTNER_DEDUCTIONS = ["none", "basis", "payable"] as const;
export const PARTNER_PAYMENT_STATES = ["unpaid", "partial", "paid", "overpaid", "recoverable", "not_due"] as const;
export const PARTNER_EXIT_TYPES = ASSET_EXIT_TYPES;
const text = (max: number) => z.string().trim().min(1).max(max);
const evidence = text(1000), uuid = z.string().uuid(), positive = z.number().int().positive().max(10_000_000);
const revision = z.number().int().min(1).max(2_000_000_000);
const at = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const distinct = (items: string[]) => new Set(items).size === items.length;
const currency = z.string().refine((value): value is RentalCurrency => RENTAL_CURRENCY_CODES.includes(value as RentalCurrency));
const minutes = z.number().int().min(0).max(525600);
export const partnerMonth = z.string().regex(/^[1-9][0-9]{3}-(0[1-9]|1[0-2])$/u);
export const partnerOperation = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
export const partnerTermsSchema = z.object({
  operatorId: assetProfileId, agreementNo: text(100), ownerName: text(200), qualification: evidence, qualifiedUntil: at,
  itemGroupId: assetProfileId, locationId: assetProfileId, returnLocationIds: z.array(assetProfileId).min(1).max(100).refine(distinct),
  source: z.enum(["entrusted", "leased"]), plannedQuantity: positive, expectedAt: at, startAt: at, endAt: at,
  rentalAuthorized: z.boolean(), exitTypes: z.array(z.enum(PARTNER_EXIT_TYPES)).max(4).refine(distinct),
  purpose: z.literal("rental"), modes: z.array(z.enum(RENTAL_FULFILLMENT_MODES)).min(1).refine(distinct),
  outboundMinutes: minutes, recoveryMinutes: minutes, turnaroundMinutes: minutes,
  liability: evidence, maintenance: evidence, insurance: evidence, recallTerms: evidence, currency,
  fee: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("share"), rateBps: z.number().int().min(0).max(10000), deduction: z.enum(PARTNER_DEDUCTIONS) }).strict(),
    z.object({ mode: z.literal("fixed"), dayBasis: z.literal("started_business_day"), dailyUnitFee: acquisitionMoney, earlyReturnRelief: z.boolean(),
      deduction: z.enum(["none", "payable"]) }).strict()
  ]), splitDisputed: z.boolean()
}).strict().refine(t => Date.parse(t.startAt) < Date.parse(t.endAt) && Date.parse(t.endAt) <= Date.parse(t.qualifiedUntil)
  && Date.parse(t.expectedAt) < Date.parse(t.endAt) && (t.source === "entrusted") === (t.fee.mode === "share"),
  "协议的经营区间、资质、预计到货或费用模式不一致");
export type PartnerTerms = z.infer<typeof partnerTermsSchema>;
const command = z.object({ operationId: partnerOperation, expectedRevision: revision, confirmed: z.literal(true),
  reason: text(500), evidenceReference: evidence }).strict();
const original = z.object({ kind: z.enum(["asset", "lot"]), id: assetProfileId, revision }).strict();
/** 原签收或终止可同时核对已实际发生的后继来源。单件沿原序列号交接核对，批次沿同单位的本次签退量。
 * 替换占用整份原接收，不能再将其退回份额用于权属接续。这里只引用新取得或新协议。 */
const ownershipChange = z.object({
  exitId: uuid, exitRevision: revision, quantity: positive, target: original, effectiveAt: at,
  counterpartyConfirmation: evidence, evidenceReference: evidence,
  basis: z.discriminatedUnion("type", [
    z.object({ type: z.literal("purchase"), claims: z.array(z.object({ claimId: uuid, revision }).strict())
      .min(1).max(30).refine(rows => distinct(rows.map(row => row.claimId))) }).strict(),
    z.object({ type: z.literal("transfer"), agreementId: uuid, agreementRevision: revision, receiptId: uuid }).strict()
  ])
}).strict();
export type PartnerOwnershipChange = z.infer<typeof ownershipChange>;
const ownershipChanges = z.array(ownershipChange).min(1).max(100).refine(rows => distinct(rows.map(row => row.exitId))
  && distinct(rows.map(row => JSON.stringify([row.target.kind, row.target.id]))));
const receipt = command.extend({ receiptId: uuid });
const settlement = command.extend({ settlementId: uuid });
const paidAmount = acquisitionMoney.refine(n => n > 0);
const payment = settlement.extend({ reference: text(200), occurredAt: at, currency, amount: paidAmount,
  allocations: z.array(z.object({ lineId: uuid, amount: paidAmount }).strict()).min(1).max(1000)
    .refine(rows => distinct(rows.map(row => row.lineId))).optional() });
export const partnerCommand = z.discriminatedUnion("action", [
  command.extend({ action: z.literal("draft"), expectedRevision: revision.or(z.literal(0)), terms: partnerTermsSchema }),
  command.extend({ action: z.literal("activate"), counterpartyConfirmation: evidence, rateConfirmed: z.literal(true) }),
  command.extend({ action: z.literal("extend"), endAt: at, qualifiedUntil: at, qualification: evidence, counterpartyConfirmation: evidence }),
  command.extend({ action: z.literal("receive"), target: original, receivedAt: at, quantity: positive,
    claimIds: z.array(uuid).min(1).max(30).refine(distinct), condition: z.enum(["accepted", "damaged"]),
    replacesReceiptId: uuid.nullable(), replacesAgreement: z.object({ id: uuid, revision }).strict().optional() }),
  receipt.extend({ action: z.literal("inspect"), inspectedAt: at }),
  // 签退仍独占原交接，实物再登记不代办取得或权属确认。
  receipt.extend({ action: z.literal("reenter"), returnExitId: uuid, exitRevision: revision, assetNo: text(191), serialNo: text(191) }),
  command.extend({ action: z.literal("recall"), receiptId: uuid.nullable(), effectiveAt: at, notifiedAt: at }),
  receipt.extend({ action: z.literal("return"), exitId: uuid, exitRevision: revision, quantity: positive, condition: text(500),
    attachmentReferences: z.array(text(200)).max(30).refine(distinct), ownershipChanges: ownershipChanges.optional() }),
  command.extend({ action: z.literal("terminate"), effectiveAt: at, ownershipChanges: ownershipChanges.optional() }),
  command.extend({ action: z.literal("account"), beneficiary: text(200), accountReference: assetProfileId,
    accountLastFour: z.string().regex(/^[0-9]{4}$/u), verifiedAt: at }),
  command.extend({ action: z.literal("reconcile"), month: partnerMonth, previewToken: z.string().regex(/^[a-f0-9]{64}$/u) }),
  settlement.extend({ action: z.literal("submit") }),
  settlement.extend({ action: z.literal("dispute"), lineId: uuid }),
  settlement.extend({ action: z.literal("resolve"), lineId: uuid, claimReferences: partnerClaimReferences.optional() }),
  settlement.extend({ action: z.literal("confirm") }),
  payment.extend({ action: z.literal("pay"), accountRevision: revision, channel: text(100), beneficiary: text(200) }),
  payment.extend({ action: z.literal("reverse_payment"), paymentId: uuid })
]);
export type PartnerCommand = z.infer<typeof partnerCommand>;
export type PartnerInput<A extends PartnerAction> = Extract<PartnerCommand, { action: A }>;
export const partnerListQuery = z.object({ operatorId: assetProfileId.optional(), ownerName: text(200).optional(), locationId: assetProfileId.optional(),
  itemGroupId: assetProfileId.optional(), status: z.enum(PARTNER_STATUSES).optional(), expiresBy: at.optional(), after: uuid.optional() }).strict();
export type PartnerListQuery = z.input<typeof partnerListQuery>;
export const PARTNER_ASSET_STATES = ["inspection_pending", "held", "in_use", "in_transit", "return_pending", "exited"] as const;
export const partnerAssetQuery = partnerListQuery.extend({ agreementId: uuid.optional(), status: z.enum(PARTNER_ASSET_STATES).optional() });
export type PartnerAssetQuery = z.input<typeof partnerAssetQuery>;
/** 地点取当前保管店，在途或全部退出时为空。待签收含部分交回，已从在册余量扣除。 */
export interface PartnerAssetPosition {
  agreementId: string; agreementNo: string; revision: number; ownerName: string; operatorId: string; partnerName: string;
  receiptId: string; target: PartnerReceipt["target"]; itemGroupId: string; locationId: string | null;
  status: typeof PARTNER_ASSET_STATES[number]; receivedAt: string; quantity: number; remainingQuantity: number;
  pendingReturnQuantity: number; recalledAt: string | null; expiresAt: string;
  /** rentalAuthorized 为协议条款，authorizedFrom 为双方确认与验收登记后的起点。指定租期仍由报价复核。 */
  rentalAuthorized: boolean; authorizedFrom: string | null;
  conflicts: PartnerAgreement["conflicts"];
}
export type PartnerAssetList = { rows: PartnerAssetPosition[]; nextAfter: string | null; observedAt: string };
export interface PartnerAgreementSummary {
  id: string; revision: number; status: typeof PARTNER_STATUSES[number]; agreementNo: string; operatorId: string;
  partnerName: string; ownerName: string; locationId: string; itemGroupId: string; startAt: string; endAt: string;
  plannedQuantity: number; receivedQuantity: number; returnedQuantity: number; recalledAt: string | null;
}
export interface PartnerReceipt {
  id: string; target: z.infer<typeof original>; quantity: number; receivedAt: string; recordedAt: string; acceptedAt: string | null;
  /** 替代型号须由新协议单独接收。跨协议时指向原签退已核定的版本，原件不可见时两项引用均为空。 */
  replacesAgreement?: PartnerInput<"receive">["replacesAgreement"] | null;
  replacesReceiptId: string | null; receiptReferences: Array<{ acquisitionId: string; revision: number; lineId: string;
    claimId: string; receiptId: string; quantity: number }>; recalledAt: string | null;
  returns: Array<{ exitId: string; exitRevision: number; quantity: number; handedOverAt: string; locationId: string;
    condition: string; evidenceReference: string; attachmentReferences: string[] }>;
}
/** 一次原实物退出。return_to_owner 另核合作方签收，其他授权处置不计作供应方退回。 */
export interface PartnerHandover {
  receiptId: string; exitId: string; exitRevision: number; type: typeof PARTNER_EXIT_TYPES[number];
  quantity: number; remainingQuantity: number; handedOverAt: string; recordedAt: string;
  /** 原库存所在地点与实际处置地点。原单未另指定处置地点时两者相同。 */
  sourceLocationId: string; locationId: string;
  awaitingAcknowledgement: boolean;
}
export interface PartnerAccount {
  revision: number; beneficiary: string; accountReference: string; accountLastFour: string; verifiedAt: string; evidenceReference: string;
}
/** 新对账冻结原费用行和逐件份额或上游实租数量日。旧原件缺少这些字段时不按现价或最新交接重建。 */
export interface PartnerSettlementSource {
  kind: "received" | "refunded" | "voided" | "fixed" | "work_order";
  sourceId: string; key: string; revision: string; amount: number; occurredAt: string; recordedAt: string;
  /** 可归属到本次扣项的原工单价内税。扣分成基数时沿用未税口径，直接扣应付沿实际确认费用。 */
  workIncludedTax?: number;
  rent?: { orderLineId: string; quoteLine: number; feeAmount: number; attributedAmount: number; confirmedAt: string; cashEventId: string;
    /** 企业核销冲销仍引用原核销事件。冲销号及原登记分开保留，跨月时可按原分录键核回同一份额。 */
    reversal?: { id: string; originalKey: string; originalOccurredAt: string; originalRecordedAt: string };
    /** amount 保留原实收或实退。整笔可核的价内税仅在分成基数中扣一次，退款沿同一报价的税额变化。 */
    tax?: { basis: "quote" | "adjusted" | "reduction"; quoteId: string; rate: number; includedTax: number };
    /** 原人工归属正式撤销后，本期该份额为零。原发生日和分录键不变，登记日取撤销日，原款不发生收退。 */
    withdrawal?: { id: string; allocationId: string; originalAmount: number; originalRecordedAt: string };
    /** 原费用核减。本接收份额跨服务月合计的负数，只作依据，不能与实收或实退相加。 */
    reduction?: { key: string; revision: string; amount: number; recordedAt: string } };
  fixed?: { quantity: number; days: number; dailyUnitFee: number; exitId: string | null; exitRevision: number | null;
    /** 正式终止截短计费时引用原终止修订，原计价版本仍沿来源 revision。 */
    terminationRevision?: number };
}
export interface PartnerSettlementLine {
  receiptId: string; target: PartnerReceipt["target"]; quantity: number; base: number | null; deductions: number | null;
  payable: number | null; previouslyConfirmed: number; difference: number | null; gaps: string[];
  /** 同一接收历次已确认的计提基数及本次更正后的累计基数。扣应付时另列本次扣项变化。 */
  share?: { rateBps: number; basisBefore: number; basisAfter: number; deductionChange: number };
  sources: PartnerSettlementSource[];
}
export interface PartnerPreview {
  month: string; currency: RentalCurrency; zone: string; termsRevision: number;
  lines: PartnerSettlementLine[]; difference: number | null; previewToken: string;
  /** 同月已确认单中仍在争议的原行。协议允许分拆时，这些接收不参与本次追加。 */
  deferredLines?: Array<{ settlementId: string; lineId: string; receiptId: string }>;
  /** 相对各接收当月最后确认的原件和金额。零差额也可有新增退款或更正依据。 */
  hasChanges: boolean;
}
export interface PartnerSettlement extends Omit<PartnerPreview,"lines" | "hasChanges"> {
  id: string; status: "reconciling" | "submitted" | "confirmed" | "superseded"; confirmedAt: string | null; accountRevision: number | null;
  paymentStatus: typeof PARTNER_PAYMENT_STATES[number] | null;
  lines: Array<PartnerSettlementLine & { id: string; disputed: boolean; confirmed: boolean }>;
  paid: number | null; outstanding: number | null; payments: Array<{ id: string; action: "pay" | "reverse_payment";
    paymentId: string | null; amount: number; currency: RentalCurrency; reference: string; occurredAt: string; recordedAt: string;
    beneficiary: string; channel: string; accountRevision: number; evidenceReference: string;
    allocations: Array<{ lineId: string; amount: number }> }>;
}
export interface PartnerTermsVersion {
  revision: number; recordedAt: string; action: "activate" | "extend";
  counterpartyConfirmation: string; evidenceReference: string;
  terms: Omit<PartnerTerms,"fee"> & { fee: PartnerTerms["fee"] | null };
}
/** 后台代办仅出具指定合作方、协议和月份的已确认行。target 取当时接收的实物及修订。
 * 每次调整只计 difference。实付沿该行原凭证分摊，缺凭据为 null，全额冲回为 0。 */
export interface PartnerStatement {
  agreementId: string; agreementNo: string; operatorId: string; partnerName: string; revision: number;
  month: string; currency: RentalCurrency; zone: string; mode: PartnerTerms["fee"]["mode"];
  settlements: Array<{
    id: string; termsRevision: number; confirmedAt: string; difference: number; paid: number | null;
    outstanding: number; paymentStatus: NonNullable<PartnerSettlement["paymentStatus"]>;
    lines: Array<{ id: string; receiptId: string; kind: PartnerReceipt["target"]["kind"]; target: PartnerReceipt["target"];
      quantity: number; receivedAt: string; base: number; deductions: number | null; payable: number; previouslyConfirmed: number;
      difference: number; disputed: boolean; paid: number | null; outstanding: number;
      paymentStatus: NonNullable<PartnerSettlement["paymentStatus"]> }>;
  }>;
  previewToken: string; canExport: boolean;
}
export interface PartnerAgreement extends PartnerAgreementSummary {
  terms: PartnerTermsVersion["terms"]; termsRevision: number; versions: PartnerTermsVersion[];
  handovers: PartnerHandover[]; activatedAt: string | null; terminatedAt: string | null;
  /** 读取须同时具备原协议及后继原件的当前权限。 */
  ownershipChanges: Array<PartnerOwnershipChange & { revision: number; recordedAt: string }> | null;
  receipts: PartnerReceipt[]; settlements: PartnerSettlement[] | null; accounts: PartnerAccount[] | null;
  history: Array<{ revision: number; action: PartnerAction; recordedAt: string; recordedBy: string; reason: string; evidenceReference: string;
    /** 召回的 receiptId 为 null 表示整份协议。通知、生效和登记分别沿原件读取，签退引用实际交接修订。 */
    receiptId?: string | null; notifiedAt?: string; effectiveAt?: string; exitId?: string; exitRevision?: number;
    /** 再登记只向有权读取后继实物的操作者提供原编号和稳定资产引用。 */
    reenteredAssetId?: string; reenteredAssetNo?: string;
    /** 按原事件关联受权结算单、争议行及本次核款记录。冲回的原付款见对应 payments 行。 */
    settlementId?: string; lineId?: string; paymentId?: string }>;
  /** poolOnly 表示原单只能定位到地点和型号，不能认定占用的就是该件或该批。 */
  conflicts: Array<{ receiptId: string; code: "reservation" | "work_order" | "control" | "in_transit" | "in_use" | "disposition" | "source_changed";
    poolOnly?: true }>;
}
export type PartnerList = { rows: PartnerAgreementSummary[]; nextAfter: string | null };
export type PartnerOperation = { status: "unknown" } | ({ id: string; action: PartnerAction; operationId: string } & (
  { status: "committed"; revision: number; eventId: string; recordedAt: string } |
  { status: "rejected"; expectedRevision: number; message: string }));
