/** 冻结保险人原报价与当前订单标的逐项核对。未知事故时点交资格原件保留，已确认承保历史沿原保单版本。 */
import { createHash } from "node:crypto";
import { ConflictException } from "@nestjs/common";
import type { InsuranceOffer, InsurancePlan, InsurancePolicy, InsuranceProduct, InsuranceSubject, InsuranceRelated } from "./rental-insurance";
import { insuranceCompareTime, insuranceSameTime } from "./rental-insurance";
import type { InsuranceOrderSource } from "./rental-insurance-ports";
import { requestFingerprint as hash } from "./postgres-idempotency";

export { insuranceCompareTime, insuranceSameTime } from "./rental-insurance";

export const insuranceSubjectKey = (subject: InsuranceSubject) => subject.kind + ":" + (subject.allocationId ?? subject.orderLineId);

/** 派生期间可沿同一原时点的旧写法核回；保单正文、修订、顺序和缺失字段仍须完全相同。
 * 不把被毫秒截断的旧边界当成当前精确原件，也不重写旧报价及其摘要。 */
export function insuranceSameRelated(left: readonly InsuranceRelated[], right: readonly InsuranceRelated[]) {
  return left.length === right.length && left.every((entry, index) => {
    const { policyPeriods: periods, ...identity } = entry;
    const { policyPeriods: other, ...otherIdentity } = right[index];
    if (hash(identity) !== hash(otherIdentity)) return false;
    if (periods === undefined || other === undefined) return periods === other;
    return periods.length === other.length && periods.every((period, position) => {
      const { coverageFrom, coverageTo, ...facts } = period;
      const { coverageFrom: otherFrom, coverageTo: otherTo, ...otherFacts } = other[position];
      return hash(facts) === hash(otherFacts) && insuranceSameTime(coverageFrom, otherFrom) && insuranceSameTime(coverageTo, otherTo);
    });
  });
}

export function insuranceSameProduct(left: InsuranceProduct, right: InsuranceProduct) {
  const { validFrom, validTo, ...identity } = left;
  const { validFrom: otherFrom, validTo: otherTo, ...otherIdentity } = right;
  return hash(identity) === hash(otherIdentity) && insuranceSameTime(validFrom, otherFrom) && insuranceSameTime(validTo, otherTo);
}

export function insuranceSameCoveredSubject(left: InsuranceOffer["subjects"][number], right: InsuranceOffer["subjects"][number]) {
  const { coverageFrom, coverageTo, ...identity } = left;
  const { coverageFrom: otherFrom, coverageTo: otherTo, ...otherIdentity } = right;
  return hash(identity) === hash(otherIdentity) && insuranceSameTime(coverageFrom, otherFrom) && insuranceSameTime(coverageTo, otherTo);
}

export function insuranceSubjects(source: InsuranceOrderSource, plan: InsurancePlan, prior: InsurancePolicy | null = null) {
  // 分批归还会拆出真实分配，退保仍须引用原保单全部标的及份额。
  const candidates = plan.action === "cancel"
    ? prior?.subjects.map(({ coverageFrom: _from, coverageTo: _to, ...subject }) => subject) ?? [] : source.subjects;
  const all = new Map(candidates.map(subject => [insuranceSubjectKey(subject), subject]));
  if (all.size !== candidates.length || plan.action === "cancel" && (!prior || plan.subjects.length !== candidates.length))
    throw new ConflictException("退保须逐项核对原承保标的及全部份额");
  const used = new Set<string>(), lines = new Map<string, Set<string>>();
  return plan.subjects.map(reference => {
    const key = reference.kind + ":" + reference.id, subject = all.get(key);
    const active = source.subjectStates.find(entry => entry.kind === reference.kind && entry.id === reference.id);
    if (!subject || used.has(key) || reference.quantity > subject.quantity || subject.assetId && reference.quantity !== 1
      || plan.action === "cancel" && reference.quantity !== subject.quantity
      || plan.action !== "cancel" && reference.kind === "order_line"
        && (active?.activeQuantity === undefined || reference.quantity > active.activeQuantity))
      throw new ConflictException("投保标的重复、份额或原件已变化");
    used.add(key);
    const kinds = lines.get(subject.orderLineId) ?? new Set<string>();
    kinds.add(subject.kind); lines.set(subject.orderLineId, kinds);
    if (kinds.size > 1) throw new ConflictException("同一订单行与其分配标的不能重复投保同一份额");
    return { ...subject, quantity: reference.quantity };
  });
}

const invalidInsuranceBasis = () => new ConflictException("保险人产品、资格、标的或冻结报价不可核对，请重新准备");
const coveredBefore = (prior: InsurancePolicy | null, subject: InsuranceSubject) => prior?.subjects.find(entry =>
  insuranceSubjectKey(entry) === insuranceSubjectKey(subject) && entry.quantity >= subject.quantity
  && entry.assetId === subject.assetId && entry.itemGroupId === subject.itemGroupId && entry.orderLineId === subject.orderLineId);

/** 外询前只核原计划与已知原件；保险人资格和报价仍在返回、提交及派发时逐次核验。 */
export function assertInsurancePlan(source: InsuranceOrderSource, plan: InsurancePlan, prior: InsurancePolicy | null, now: Date) {
  const selected = insuranceSubjects(source, plan, prior), nowAt = now.toISOString();
  const cancellation = plan.action === "cancel";
  if (plan.action === "apply" && ["completed", "cancelled", "closed"].includes(source.status.toLowerCase())
    || !(insuranceCompareTime(nowAt, plan.effectiveAt) <= 0)
    || !(insuranceCompareTime(plan.coverageFrom, plan.coverageTo) < 0)
    || plan.action === "apply" && (prior !== null || insuranceCompareTime(plan.coverageFrom, plan.effectiveAt) < 0)
    || plan.action !== "apply" && !prior
    || plan.action === "amend" && !prior?.product.changeSupported
    || prior && !cancellation && source.currency !== prior.currency) throw invalidInsuranceBasis();
  // 退保报价必须沿原产品和保障期间；这些条件不需要先向保险人发送订单资料。
  if (cancellation && (!prior || !prior.product.cancellationSupported
    || plan.productId !== prior.product.productId || plan.productVersion !== prior.product.productVersion
    || !insuranceSameTime(plan.coverageFrom, prior.coverageFrom) || !insuranceSameTime(plan.coverageTo, prior.coverageTo)
    || plan.policyholder !== prior.policyholder.kind || plan.insured !== prior.insured.kind
    || plan.beneficiary !== prior.beneficiary.kind)) throw invalidInsuranceBasis();
  for (const subject of selected) {
    const before = coveredBefore(prior, subject);
    const state = source.subjectStates.find(entry => entry.kind === subject.kind && entry.id === (subject.allocationId ?? subject.orderLineId));
    if (!cancellation && !before && (!state
      || ["returned", "released", "cancelled", "completed", "closed"].includes(state.status.toLowerCase()))) throw invalidInsuranceBasis();
  }
  return selected;
}

export function assertInsuranceOffer(offer: InsuranceOffer, source: InsuranceOrderSource, plan: InsurancePlan,
  prior: InsurancePolicy | null, now: Date) {
  const invalid = invalidInsuranceBasis;
  const product = offer.product, selected = assertInsurancePlan(source, plan, prior, now);
  const nowAt = now.toISOString(), cancellation = plan.action === "cancel";
  if (offer.sourceVersion !== source.sourceVersion || product.productId !== plan.productId || product.productVersion !== plan.productVersion
    || product.termsHash !== createHash("sha256").update(product.terms).digest("hex")
    || offer.currency !== (cancellation ? prior?.currency : source.currency)
    || !product.regions.includes(offer.region) || !cancellation && (!product.categoryCodes.includes(source.categoryCode)
      || !(insuranceCompareTime(product.validFrom, nowAt) <= 0 && insuranceCompareTime(nowAt, product.validTo) < 0))
    || !(insuranceCompareTime(nowAt, offer.expiresAt) < 0)
    || !insuranceSameTime(offer.coverageFrom, plan.coverageFrom) || !insuranceSameTime(offer.coverageTo, plan.coverageTo)
    || plan.action === "amend" && !product.changeSupported
    || plan.action === "cancel" && !product.cancellationSupported) throw invalid();
  // 批改沿原保单身份和计价单位，原条款的变更许可同样参与核验。
  if (prior && (product.insurer.id !== prior.product.insurer.id || offer.currency !== prior.currency)) throw invalid();
  if (cancellation && (!prior || !insuranceSameProduct(product, prior.product) || offer.region !== prior.region
    || !insuranceSameTime(offer.coverageFrom, prior.coverageFrom) || !insuranceSameTime(offer.coverageTo, prior.coverageTo)
    || offer.sumInsured !== prior.sumInsured || offer.deductible !== prior.deductible)) throw invalid();
  const required = ["region", "subject", "parties", "period", "pre_existing_risk"] as const;
  const rules = new Set(offer.eligibility.map(item => item.rule));
  if (rules.size !== offer.eligibility.length || required.some(rule => !rules.has(rule))
    || offer.eligibility.some(item => !item.passed) || offer.subjects.length !== selected.length) throw invalid();
  for (const field of ["policyholder", "insured", "beneficiary"] as const) {
    const party = offer[field], expected = plan[field] === "tenant" ? source.tenantId : source.customerId;
    if (party.kind !== plan[field] || (cancellation ? hash(party) !== hash(prior?.[field]) : party.id !== expected)) throw invalid();
  }
  const quoted = new Map(offer.subjects.map(subject => [insuranceSubjectKey(subject), subject]));
  if (quoted.size !== selected.length) throw invalid();
  for (const subject of selected) {
    const item = quoted.get(insuranceSubjectKey(subject));
    if (!item) throw invalid();
    const { coverageFrom, coverageTo, ...identity } = item;
    if (hash(identity) !== hash(subject) || !(insuranceCompareTime(coverageFrom, coverageTo) < 0)
      || insuranceCompareTime(coverageFrom, offer.coverageFrom) < 0 || insuranceCompareTime(coverageTo, offer.coverageTo) > 0
      || product.itemGroupIds.length && !product.itemGroupIds.includes(subject.itemGroupId)
      || !product.subjectKinds.includes(subject.kind === "order_line" ? "order_line" : subject.assetId ? "serialized" : "quantity")) throw invalid();
    const before = coveredBefore(prior, subject);
    if (cancellation && (!before || !insuranceSameCoveredSubject(item, before))) throw invalid();
    if ((!before || !insuranceSameTime(coverageFrom, before.coverageFrom))
      && insuranceCompareTime(coverageFrom, plan.effectiveAt) < 0) throw invalid();
  }
  return selected;
}
