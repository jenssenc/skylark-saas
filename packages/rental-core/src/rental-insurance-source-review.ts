/** 原保障/申请与当前获权订单的差异投影。不查供方、不改原件，也不从差异推定退保或保障已延长。 */
import type { InsuranceSourceReview } from "./rental-insurance";
import { insuranceSameTime, insuranceSubjectKey } from "./rental-insurance-policy";
import type { InsuranceOrderSource } from "./rental-insurance-ports";
import type { InsuranceRecord } from "./postgres-rental-insurance";
import { requestFingerprint as hash } from "./postgres-idempotency";

type SubjectState = InsuranceOrderSource["subjectStates"][number];
const stateKey = (state: SubjectState) => state.kind + ":" + state.id;
const activeQuantity = (subject: InsuranceOrderSource["subjects"][number], state: SubjectState | undefined) => {
  const quantity = state?.activeQuantity;
  return quantity !== undefined && Number.isSafeInteger(quantity) && quantity >= 0 && quantity <= subject.quantity ? quantity : null;
};

function subjectEvidence(source: InsuranceOrderSource) {
  const subjects = new Map(source.subjects.map(subject => [insuranceSubjectKey(subject), subject]));
  const states = new Map(source.subjectStates.map(state => [stateKey(state), state]));
  // 重复、孤立状态和缺少原分配号均不能由 Map 的最后一行替代一一对应的原件。
  const ambiguous = !subjects.size || subjects.size !== source.subjects.length || states.size !== source.subjectStates.length
    || [...states.keys()].some(key => !subjects.has(key))
    || source.subjects.some(subject => subject.kind === "allocation" ? !subject.allocationId : subject.allocationId !== null);
  let stateUnavailable = false, quantityUnavailable = false;
  for (const [key, subject] of subjects) {
    const state = states.get(key);
    if (!state?.status.trim()) stateUnavailable = true;
    if (subject.kind === "order_line" && activeQuantity(subject, state) === null) quantityUnavailable = true;
  }
  return { subjects, states, ambiguous, stateUnavailable, quantityUnavailable };
}

/** 只核来源内标的、状态与有效份额是否齐全，不授予投保权，也不改变旧保单或退保依据。 */
export function insuranceSourceSubjectsAvailable(source: InsuranceOrderSource) {
  const evidence = subjectEvidence(source);
  return !evidence.ambiguous && !evidence.stateUnavailable && !evidence.quantityUnavailable;
}

export function insuranceSourceReview(record: InsuranceRecord, current: InsuranceOrderSource | null): InsuranceSourceReview | undefined {
  // 已承保及已退保仍取接受该原件的申请，不能被后续批改草稿、拒绝或未知申请替代。
  const accepted = record.policy && record.requests.filter(request => request.observation?.outcome === "accepted").at(-1);
  const request = accepted || (!record.draft && record.requests.at(-1));
  const original = request ? request.dispatch.source : record.draft?.source;
  if (!original) return undefined;
  const review: InsuranceSourceReview = { status: current ? "compared" : "unavailable",
    basis: accepted ? "policy" : request ? "request" : "draft", requestId: request ? request.id : null,
    originalSourceVersion: original.sourceVersion, currentSourceVersion: current?.sourceVersion ?? null,
    rentalPeriod: { original: { startAt: original.startAt, endAt: original.endAt },
      current: current && { startAt: current.startAt, endAt: current.endAt } }, differences: [], subjectChanges: [], gaps: [] };
  if (!current) { review.gaps.push("current_source_unavailable"); return review; }
  const differences = new Set<InsuranceSourceReview["differences"][number]>();
  const gaps = new Set<InsuranceSourceReview["gaps"][number]>();
  if (!insuranceSameTime(original.startAt, current.startAt) || !insuranceSameTime(original.endAt, current.endAt)) differences.add("rental_period");
  if (original.customerId !== current.customerId || original.customerType !== current.customerType) differences.add("customer");
  if (hash([...original.locationIds].sort()) !== hash([...current.locationIds].sort())) differences.add("locations");
  if (original.status !== current.status) differences.add("order_status");
  if (original.currency !== current.currency) differences.add("currency");
  if (original.categoryCode !== current.categoryCode) differences.add("category");
  if (hash(original.incidents) !== hash(current.incidents)) differences.add("incidents");
  const before = subjectEvidence(original), after = subjectEvidence(current);
  if (before.ambiguous) gaps.add("original_subjects_ambiguous");
  if (after.ambiguous) gaps.add("current_subjects_ambiguous");
  if (before.stateUnavailable) gaps.add("original_subject_state_unavailable");
  if (after.stateUnavailable) gaps.add("current_subject_state_unavailable");
  if (before.quantityUnavailable) gaps.add("original_active_quantity_unavailable");
  if (after.quantityUnavailable) gaps.add("current_active_quantity_unavailable");
  if (!before.ambiguous && !after.ambiguous) for (const key of new Set([...before.subjects.keys(), ...after.subjects.keys()])) {
    const subject = before.subjects.get(key), next = after.subjects.get(key);
    const rawState = before.states.get(key), rawNextState = after.states.get(key);
    const state = subject && rawState?.status.trim()
      ? { status: rawState.status, activeQuantity: activeQuantity(subject, rawState) } : null;
    const nextState = next && rawNextState?.status.trim()
      ? { status: rawNextState.status, activeQuantity: activeQuantity(next, rawNextState) } : null;
    const changedSubject = hash(subject ?? null) !== hash(next ?? null);
    const changedState = !!state && !!nextState && state.status !== nextState.status;
    const changedQuantity = state?.activeQuantity != null && nextState?.activeQuantity != null
      && state.activeQuantity !== nextState.activeQuantity;
    if (changedSubject) differences.add("subjects");
    if (changedState) differences.add("subject_state");
    if (changedQuantity) differences.add("active_quantity");
    if (changedSubject || changedState || changedQuantity || !!state !== !!nextState
      || state?.activeQuantity !== nextState?.activeQuantity) review.subjectChanges.push({
      original: subject ?? null, current: next ?? null,
      originalState: state, currentState: nextState });
  }
  if (!differences.size && !gaps.size && original.sourceVersion !== current.sourceVersion) differences.add("other");
  review.differences = [...differences]; review.gaps = [...gaps];
  review.status = gaps.size ? "unavailable" : "compared";
  return review;
}
