/** 客户端只确认当前原提案；缺少服务端有效期、期次或原单绑定时不得猜测后继续。 */
import type { RentalCycleAgreement, RentalCyclePeriod, RentalCycleReschedulePreview } from "../src/recurring-rental";

const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const cents = (value: number) => Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 100))
  && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
export const cycleRescheduleProposalId = (value: unknown): value is string => typeof value === "string"
  && /^cycle-reschedule:[a-f0-9]{64}$/.test(value);

/** 原签约保持不动；仅沿同协议、同原单且连续的生效改期取当前区间。缺件不退回旧租期。 */
export function cycleRescheduleTerm(view: RentalCycleAgreement) {
  if (!Array.isArray(view.reschedules)) return;
  let startAt = view.plan.startAt, endAt = view.plan.endAt, payable = view.plan.payable, revision = 1;
  const changes = new Set<string>(), proposals = new Set<string>();
  for (const row of view.reschedules) {
    if (row.agreementId !== view.agreementId || row.orderId !== view.orderId || row.planHash !== view.planHash
      || !id(row.changeId) || !cycleRescheduleProposalId(row.proposalId) || !hash(row.sourceHash)
      || changes.has(row.changeId) || proposals.has(row.proposalId) || !Number.isSafeInteger(row.appliedRevision)
      || row.appliedRevision <= revision || row.appliedRevision > view.revision || row.revision + 2 !== row.appliedRevision
      || row.originalStartAt !== startAt || row.originalEndAt !== endAt || row.currency !== view.currency
      || ![row.startAt,row.endAt,row.appliedAt].every(instant) || !(Date.parse(row.startAt) < Date.parse(row.endAt))
      || ![row.payableAmount,row.differenceAmount].every(cents) || row.payableAmount < 0
      || Math.round((row.payableAmount - payable) * 100) !== Math.round(row.differenceAmount * 100)) return;
    changes.add(row.changeId); proposals.add(row.proposalId);
    startAt = row.startAt; endAt = row.endAt; payable = row.payableAmount; revision = row.appliedRevision;
  }
  return {startAt,endAt,payable};
}

function samePeriod(value: RentalCyclePeriod | null, period: RentalCyclePeriod | undefined) {
  if (!period) return value === null;
  return !!value && value.sequence === period.sequence && value.startAt === period.startAt && value.endAt === period.endAt
    && value.periodStartAt === period.periodStartAt && value.periodEndAt === period.periodEndAt
    && value.days === period.days && value.periodDays === period.periodDays && value.roundingCent === period.roundingCent
    && value.issueAt === period.issueAt && value.dueAt === period.dueAt && value.amount === period.amount;
}

function validSchedule(periods: RentalCyclePeriod[], start: string, end: string, amount: number) {
  if (!Array.isArray(periods) || !periods.length || periods.length > 366 || !cents(amount)) return false;
  let through = start, total = 0;
  for (const [index,p] of periods.entries()) {
    if (!p || p.sequence !== index + 1 || p.startAt !== through || ![p.endAt,p.periodStartAt,p.periodEndAt,p.issueAt,p.dueAt].every(instant)
      || !(Date.parse(p.endAt) > Date.parse(p.startAt)) || Date.parse(p.periodStartAt) > Date.parse(p.startAt)
      || Date.parse(p.periodEndAt) < Date.parse(p.endAt) || !Number.isSafeInteger(p.days) || !Number.isSafeInteger(p.periodDays)
      || p.days <= 0 || p.days > p.periodDays || p.roundingCent !== 0 && p.roundingCent !== 1 || !cents(p.amount) || p.amount < 0) return false;
    through = p.endAt; total += Math.round(p.amount * 100);
  }
  return through === end && Number.isSafeInteger(total) && total === Math.round(amount * 100);
}

/** 原出账与本次改前计划可能来自不同修订。只核服务端逐期明细，缺原件时不在端上补差价。 */
function issuedPeriods(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview, revision: number) {
  const rows = offer.issuedAdjustments, changes = view.reschedules!;
  if (!view.bills.length) return rows === undefined || Array.isArray(rows) && !rows.length;
  if (!Array.isArray(rows) || rows.length !== view.bills.length || rows.length > 366) return false;
  const current = changes.length ? changes[changes.length-1].periods : view.plan.periods;
  const latest = changes.length ? changes[changes.length-1].payableAmount : view.plan.payable;
  if (!validSchedule(current,offer.originalStartAt,offer.originalEndAt,latest)) return false;
  let lastRevision = 2, index = 0, original = view.plan.periods;
  const seen = new Set<string>();
  for (const [i,bill] of view.bills.entries()) {
    const entry = rows[i], before = current[i], after = offer.periods[i];
    if (!entry || !bill || !id(bill.billId) || seen.has(bill.billId) || entry.billId !== bill.billId
      || bill.sequence !== i+1 || entry.sequence !== bill.sequence || !Number.isSafeInteger(entry.issuedRevision)
      || entry.issuedRevision !== bill.issuedRevision || entry.issuedRevision <= lastRevision || entry.issuedRevision > revision
      || !instant(bill.issuedAt) || !instant(bill.dueAt) || !samePeriod(entry.before,before) || !samePeriod(entry.after,after)
      || (before ? bill.amount !== before.amount || bill.dueAt !== before.dueAt || !!bill.termination
        : bill.termination !== "stopped" || bill.amount !== 0)
      || !cents(entry.differenceAmount) || Math.round(entry.differenceAmount*100) !== Math.round((after?.amount ?? 0)*100)-Math.round(bill.amount*100)) return false;
    while (index < changes.length && changes[index].appliedRevision < entry.issuedRevision) original = changes[index++].periods;
    if (changes[index]?.appliedRevision === entry.issuedRevision || !Array.isArray(original) || !original[i]
      || !cents(original[i].amount) || original[i].amount !== bill.issuedAmount) return false;
    seen.add(bill.billId); lastRevision = entry.issuedRevision;
  }
  return true;
}

function checkedPreview(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview, revision: number, now: number) {
  if (view.status !== "active" || !id(view.orderId)
    || view.orderStatus !== "reserved" && view.orderStatus !== "ready_for_pickup"
    || !Array.isArray(view.bills) || !Array.isArray(view.reschedules)) return;
  const original = cycleRescheduleTerm(view);
  if (!offer || offer.agreementId !== view.agreementId || offer.revision !== revision
    || !hash(offer.planHash) || offer.planHash !== view.planHash || view.plan.planHash !== view.planHash
    || offer.orderId !== view.orderId || !id(offer.quoteId) || offer.quoteId === view.quoteId
    || !original || offer.originalStartAt !== original.startAt || offer.originalEndAt !== original.endAt
    || !hash(offer.sourceHash) || offer.currency !== view.currency || offer.inventory !== "recheck_on_confirm"
    || ![offer.expectedUpdatedAt,offer.originalStartAt,offer.originalEndAt,offer.startAt,offer.endAt,offer.expiresAt,view.observedAt].every(instant)
    || !(Date.parse(offer.startAt) < Date.parse(offer.endAt))
    || !(Date.parse(offer.expiresAt) > Math.max(now,Date.parse(view.observedAt)))
    || Date.parse(offer.expiresAt) > Date.parse(offer.startAt)
    || ![offer.payableAmount,offer.differenceAmount,offer.additionalAmount,offer.refundReviewAmount].every(cents)
    || [offer.payableAmount,offer.additionalAmount,offer.refundReviewAmount].some(value => value < 0)
    || Math.round(offer.differenceAmount * 100) !== Math.round((offer.additionalAmount - offer.refundReviewAmount) * 100)
    || Math.round((offer.payableAmount - original.payable) * 100) !== Math.round(offer.differenceAmount * 100)
    || offer.additionalAmount > 0 && offer.refundReviewAmount > 0
    || !validSchedule(offer.periods,offer.startAt,offer.endAt,offer.payableAmount) || !issuedPeriods(view,offer,revision)) return;
  return offer;
}

/** 经办试算只核当前报价与原协议，不伪造客户待确认提案。 */
export function cycleReschedulePreview(view: RentalCycleAgreement, offer: RentalCycleReschedulePreview, now = Date.now()) {
  return checkedPreview(view, offer, view.revision, now);
}

export function currentCycleReschedule(view?: RentalCycleAgreement, now = Date.now()) {
  const proposal = view?.rescheduleProposal;
  if (!view || !proposal || !cycleRescheduleProposalId(proposal.proposalId) || proposal.preparedRevision !== view.revision
    || !instant(proposal.preparedAt) || !proposal.reason?.trim()) return;
  return checkedPreview(view, proposal.preview, view.revision - 1, now) ? proposal : undefined;
}
