/** 真实保险的产品、冻结报价及原申请合同。保费和退费是保险人报价，实收与赔款沿各自原资金凭据。 */
import { z } from "zod";
import { assetProfileId as id, ASSET_PROFILE_OPERATION_PATTERN } from "./asset-operating-profile";
import { RENTAL_CURRENCY_CODES, type RentalCurrency } from "./contracts";
import { roundMoney } from "./money";

/** 比较原 ISO 时刻，保留 UTC 偏移和毫秒以下精度；不读取当前时钟、不改冻结原文或摘要。 */
export function insuranceCompareTime(left: string, right: string) {
  const difference = Date.parse(left) - Date.parse(right);
  if (!Number.isFinite(difference)) return NaN;
  if (difference !== 0) return Math.sign(difference);
  const remainder = (value: string) => (/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/u.exec(value)?.[1] ?? "")
    .slice(3).replace(/0+$/u, "");
  const a = remainder(left), b = remainder(right), precision = Math.max(a.length, b.length);
  const first = a.padEnd(precision, "0"), second = b.padEnd(precision, "0");
  return first === second ? 0 : first < second ? -1 : 1;
}

export function insuranceSameTime(left: string, right: string) {
  return insuranceCompareTime(left, right) === 0;
}

export const INSURANCE_VIEW = "rental-core:insurance:view";
export const INSURANCE_APPLY = "rental-core:insurance:apply";
export const INSURANCE_CHANGE = "rental-core:insurance:change";
export const INSURANCE_ACTIONS = ["apply", "amend", "cancel"] as const;
export const INSURANCE_STATES = ["not_applied", "submitted", "insured", "rejected", "cancelling", "cancelled", "expired"] as const;
export const INSURANCE_REQUEST_STATES = ["prepared", "dispatching", "unknown", "observed"] as const;
export const insuranceHash = z.string().regex(/^[a-f0-9]{64}$/u);
export const insuranceOperationId = z.string().regex(new RegExp(ASSET_PROFILE_OPERATION_PATTERN));
export const insuranceTime = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)));
const text = (max: number) => z.string().trim().min(1).max(max);
const money = z.number().finite().nonnegative().max(9999999999.99).refine(value => roundMoney(value) === value);
const currency = z.string().refine((value): value is RentalCurrency => RENTAL_CURRENCY_CODES.includes(value as RentalCurrency));
const revision = z.number().int().nonnegative().max(2147483646);
export const insuranceSubject = z.object({ kind: z.enum(["allocation", "order_line"]), allocationId: id.nullable(), orderLineId: id, itemGroupId: id,
  assetId: id.nullable(), quantity: z.number().int().positive().max(2147483647) }).strict();
export type InsuranceSubject = z.infer<typeof insuranceSubject>;
export const insuranceCoveredSubject = insuranceSubject.extend({ coverageFrom: insuranceTime, coverageTo: insuranceTime });
export const insuranceParty = z.object({ kind: z.enum(["tenant", "order_customer"]), id,
  version: insuranceHash, label: text(200) }).strict();
export const insuranceProduct = z.object({ productId: text(191), productVersion: text(191), name: text(200),
  insurer: z.object({ id: text(191), name: text(200) }).strict(), termsVersion: text(191), terms: text(50000),
  termsHash: insuranceHash, regions: z.array(text(80)).min(1).max(200),
  categoryCodes: z.array(text(80)).min(1).max(100), itemGroupIds: z.array(id).max(1000),
  subjectKinds: z.array(z.enum(["serialized", "quantity", "order_line"])).min(1).max(3),
  validFrom: insuranceTime, validTo: insuranceTime,
  changeSupported: z.boolean(), cancellationSupported: z.boolean() }).strict();
export type InsuranceProduct = z.infer<typeof insuranceProduct>;
export const insurancePlan = z.object({ action: z.enum(INSURANCE_ACTIONS), productId: text(191), productVersion: text(191),
  subjects: z.array(z.object({ kind: z.enum(["allocation", "order_line"]), id,
    quantity: z.number().int().positive().max(2147483647) }).strict()).min(1).max(100),
  effectiveAt: insuranceTime, coverageFrom: insuranceTime, coverageTo: insuranceTime,
  policyholder: z.enum(["tenant", "order_customer"]), insured: z.enum(["tenant", "order_customer"]),
  beneficiary: z.enum(["tenant", "order_customer"]), consentReference: text(1000),
  coordination: z.object({ priority: z.number().int().min(1).max(100), basis: text(1000),
    precedingInsuranceIds: z.array(z.string().uuid()).max(100) }).strict() }).strict();
export type InsurancePlan = z.infer<typeof insurancePlan>;
const criterion = z.object({ rule: z.enum(["region", "subject", "parties", "period", "pre_existing_risk"]),
  passed: z.boolean(), evidenceReference: text(1000), reason: text(1000) }).strict();
export const insuranceOffer = z.object({ offerId: text(191), product: insuranceProduct,
  quoteReference: text(191), expiresAt: insuranceTime, sourceVersion: insuranceHash,
  subjects: z.array(insuranceCoveredSubject).min(1).max(100), policyholder: insuranceParty, insured: insuranceParty, beneficiary: insuranceParty,
  region: text(80), currency, premium: money, premiumDelta: z.number().finite().refine(value => roundMoney(value) === value),
  expectedRefund: money, sumInsured: money.refine(value => value > 0), deductible: money,
  coverageFrom: insuranceTime, coverageTo: insuranceTime, eligibility: z.array(criterion).min(5).max(20),
  evidenceReference: text(1000) }).strict();
export type InsuranceOffer = z.infer<typeof insuranceOffer>;
export const insuranceBinding = z.object({ provider: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/u),
  integrationId: id, configurationVersion: text(191), merchantReference: text(191) }).strict();
export type InsuranceBinding = z.infer<typeof insuranceBinding>;
export const insurancePolicy = z.object({ externalApplicationId: text(191), policyNo: text(191), policyVersion: text(191),
  sequence: z.number().int().positive().max(2147483647), limitId: text(191), product: insuranceProduct,
  subjects: z.array(insuranceCoveredSubject).min(1).max(100), policyholder: insuranceParty, insured: insuranceParty, beneficiary: insuranceParty,
  region: text(80), currency, premium: money, sumInsured: money.refine(value => value > 0), deductible: money,
  coverageFrom: insuranceTime, coverageTo: insuranceTime, effectiveAt: insuranceTime, issuedAt: insuranceTime,
  cancelledAt: insuranceTime.nullable(), evidenceReference: text(1000) }).strict();
export type InsurancePolicy = z.infer<typeof insurancePolicy>;
/** 原保单与待核申请分别保留分担依据，待核批改不覆盖已承保的适用次序。 */
export const insuranceRelated = z.object({ insuranceId: z.string().uuid(), revision: z.number().int().positive(),
  state: z.enum(INSURANCE_STATES), policy: insurancePolicy.nullable(), pendingOffer: insuranceOffer.nullable(),
  coordination: insurancePlan.shape.coordination, pendingCoordination: insurancePlan.shape.coordination.optional(),
  policyPeriods: z.array(z.object({ coverageFrom: insuranceTime, coverageTo: insuranceTime, policy: insurancePolicy,
    coordination: insurancePlan.shape.coordination }).strict().refine(value => insuranceCompareTime(value.coverageFrom, value.coverageTo) < 0))
    .max(2000).optional() }).strict();
export type InsuranceRelated = z.infer<typeof insuranceRelated>;
/** sequence 沿同一 externalApplicationId 的保险人有序原版，批改和退保换 requestId 后仍继续原序。
 * occurredAt 沿原事件且不早于本次申请登记，observedAt 为本次受信核验时刻。
 * 缺版本、未验签或未知回应须由适配返回 unknown。 */
export const insuranceObservation = z.object({ requestId: z.string().uuid(), requestHash: insuranceHash,
  binding: insuranceBinding, observedAt: insuranceTime, occurredAt: insuranceTime,
  eventId: text(191), sequence: z.number().int().positive().max(2147483647),
  externalApplicationId: text(191), outcome: z.enum(["pending", "accepted", "rejected"]),
  reason: text(2000), policy: insurancePolicy.nullable(), evidenceReference: text(1000) }).strict();
export type InsuranceObservation = z.infer<typeof insuranceObservation>;
const common = { operationId: insuranceOperationId, expectedRevision: revision, sourceVersion: insuranceHash,
  confirmed: z.literal(true), reason: text(1000) };
export const insurancePrepare = z.object({ ...common, plan: insurancePlan }).strict();
export const insuranceSubmit = z.object({ ...common, offerVersion: insuranceHash }).strict();
export type InsurancePrepare = z.infer<typeof insurancePrepare>;
export type InsuranceSubmit = z.infer<typeof insuranceSubmit>;

export interface InsuranceRequest {
  id: string; action: typeof INSURANCE_ACTIONS[number]; operationId: string;
  status: typeof INSURANCE_REQUEST_STATES[number]; createdAt: string;
  binding: InsuranceBinding; requestHash: string; offer: InsuranceOffer; offerVersion: string;
  observation: InsuranceObservation | null;
}
export const INSURANCE_SOURCE_DIFFERENCES = ["rental_period", "subjects", "subject_state", "active_quantity",
  "customer", "locations", "order_status", "currency", "category", "incidents", "other"] as const;
export const INSURANCE_SOURCE_REVIEW_GAPS = ["current_source_unavailable", "original_subjects_ambiguous", "current_subjects_ambiguous",
  "original_subject_state_unavailable", "current_subject_state_unavailable",
  "original_active_quantity_unavailable", "current_active_quantity_unavailable"] as const;
/** 仅比较已获权的订单原件，缺标的状态、有效份额或存在孤立/重复状态时 unavailable。
 * compared 只表示对照证据齐全，不裁定保障适用、自动批改、补收或退费；保单期间仍取原 policy。 */
export interface InsuranceSourceReview {
  status: "compared" | "unavailable";
  basis: "policy" | "request" | "draft"; requestId: string | null;
  originalSourceVersion: string; currentSourceVersion: string | null;
  rentalPeriod: { original: { startAt: string; endAt: string }; current: { startAt: string; endAt: string } | null };
  differences: Array<typeof INSURANCE_SOURCE_DIFFERENCES[number]>;
  subjectChanges: Array<{ original: InsuranceSubject | null; current: InsuranceSubject | null;
    originalState: { status: string; activeQuantity: number | null } | null;
    currentState: { status: string; activeQuantity: number | null } | null }>;
  gaps: Array<typeof INSURANCE_SOURCE_REVIEW_GAPS[number]>;
}
export interface RentalInsuranceView {
  orderId: string; insuranceId: string; revision: number; sourceVersion: string | null;
  state: typeof INSURANCE_STATES[number]; policy: InsurancePolicy | null;
  draft: { plan: InsurancePlan; offer: InsuranceOffer; version: string } | null;
  requests: InsuranceRequest[];
  /** 原单变化或来源对照缺证时为 true，不能据此认定已同步；已承保范围取 policy 原版本。 */
  sourceChanged: boolean;
  /** 仅在有草稿时返回，独立核该草稿版本及新投保/批改的来源完整性。退保仍核原保单，提交沿原事务重核。 */
  draftSourceChanged?: boolean;
  sourceReview?: InsuranceSourceReview;
}
export type InsuranceOperationReceipt = { status: "unknown" } | {
  orderId: string; insuranceId: string; operationId: string; action: "prepare" | "submit";
} & ({ status: "committed"; revision: number; recordedAt: string; requestId: string | null }
  | { status: "rejected"; expectedRevision: number; message: string });
export const insuranceAvailability = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), binding: insuranceBinding }).strict(),
  z.object({ status: z.literal("unavailable"),
    code: z.enum(["adapter_missing", "configuration_missing", "not_authorized", "provider_unavailable"]),
    reason: text(1000) }).strict()
]);
export type InsuranceAvailability = z.infer<typeof insuranceAvailability>;
export type InsuranceCatalog = { availability: InsuranceAvailability; sourceVersion: string; products: InsuranceProduct[] };
export type RentalInsuranceList = { orderId: string; records: RentalInsuranceView[]; nextAfter: string | null };
/** 已验签观察的原落账位置。过时事件只确认被较新原件覆盖，不产生新保单修订。 */
export interface InsuranceCallbackReceipt {
  status: "recorded" | "superseded"; orderId: string; insuranceId: string; requestId: string; eventId: string;
  sequence: number; revision: number; recordedAt: string;
}
