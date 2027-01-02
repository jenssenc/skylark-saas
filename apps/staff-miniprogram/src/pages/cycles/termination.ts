/** 终止通知和原交回复核的受权投影。金额沿原单来源，缺失字段保留待核。 */
import type { RentalCycleAgreement, RentalCycleTerminationReview } from "@rental-os/rental-core/clients/staff";
import { cycleCashLabel, cycleUnassignedUsage, cycleUsageStatus } from "@rental-os/rental-core/clients/staff";
import { orderStatusLabel } from "../../core/labels";
import { accountingMoney, accountingTime } from "../asset-ledger/accounting-record";

export function terminationHistory(view: RentalCycleAgreement) {
  const notices = view.termination?.notices;
  if (!Array.isArray(notices) || new Set(notices.map(row => row.revision)).size !== notices.length
    || notices.some(row => !Number.isSafeInteger(row.revision) || row.revision < 3 || row.revision > view.revision))
    return "本版终止通知记录缺失或冲突，请重新读取协议。";
  const at = (value: string) => accountingTime(value, view.plan.timeZone);
  return notices.length ? notices.map(row => ["通知修订 " + row.revision,
    "通知登记 " + at(row.notifiedAt), "申请交回 " + at(row.requestedReturnAt), row.reason,
    row.withdrawn && ("撤回修订 " + row.withdrawn.revision + " · " + at(row.withdrawn.recordedAt) + " · " + row.withdrawn.reason),
    row.recorded && ("交回复核修订 " + row.recorded.revision + " · " + at(row.recorded.recordedAt) + " · 整单归还登记 " + at(row.recorded.returnRecordedAt)),
    row.recorded && ("原来源摘要 " + row.recorded.sourceHash),
    !row.withdrawn && !row.recorded && "通知待门店复核"].filter(Boolean).join("\n")).join("\n\n")
    : "截至核对时点暂无终止通知。";
}

export function terminationReviewMatches(view: RentalCycleAgreement, review: RentalCycleTerminationReview) {
  return review.agreementId === view.agreementId && review.revision === view.revision && review.planHash === view.planHash
    && review.orderId === view.orderId && review.currency === view.currency && review.orderStatus === view.orderStatus
    && review.terms === view.plan.terms.termination && /^[a-f0-9]{64}$/.test(review.sourceHash) && /^[a-f0-9]{64}$/.test(review.basisVersion)
    && Number.isFinite(Date.parse(review.observedAt)) && Number.isFinite(Date.parse(review.scheduledEndAt))
    && review.mode === "return" && review.buyout === "not_configured" && typeof review.canRecord === "boolean"
    && Array.isArray(review.periods) && !!review.handovers && Array.isArray(review.handovers.pickups)
    && Array.isArray(review.handovers.returns) && Array.isArray(review.handovers.warehouseReceipts)
    && (!review.canRecord || !!review.notice && !review.notice.withdrawn && !review.notice.recorded
      && Number.isSafeInteger(review.notice.revision) && review.notice.revision >= 3 && review.notice.revision <= view.revision
      && !!review.returnRecordedAt && Number.isFinite(Date.parse(review.returnRecordedAt))
      && review.remainingQuantity === 0 && review.handovers.evidenceComplete === true);
}

export function presentTerminationReview(view: RentalCycleAgreement, review: RentalCycleTerminationReview) {
  const at = (value: string | null | undefined) => value ? accountingTime(value, view.plan.timeZone) : "待核实";
  const money = (value: number | null | undefined) => accountingMoney(value, review.currency);
  const flag = (value: boolean | null | undefined) => value == null ? "待核实" : value ? "有" : "无";
  const financial = review.financial, closeout = financial?.settlement.closeout, checks = closeout?.checks;
  const sections = [{ key: "basis", title: "终止复核依据", text: [
    "原协议修订 " + review.revision, "原订单 " + review.orderId, "原订单状态 " + orderStatusLabel(review.orderStatus),
    "核对时点 " + at(review.observedAt), "营业时区 " + view.plan.timeZone,
    "通知修订 " + (review.notice?.revision ?? "待核实"), "原终止约定 " + review.terms,
    "整单归还登记 " + at(review.returnRecordedAt), "待归还数量 " + (review.remainingQuantity ?? "待核实"),
    "当前约定结束时间 " + at(review.scheduledEndAt),
    review.noticeTiming === "before_return" ? "先通知后交回" : review.noticeTiming === "after_return" ? "交回后补通知" : "通知与交回次序待核实",
    "按原约定归还，买断尚未配置。", "原依据版本 " + review.basisVersion, "来源摘要 " + review.sourceHash].join("\n") }];
  const handovers = review.handovers;
  sections.push({ key: "handovers", title: "原单实物交接", text: [
    "交接证据 " + (handovers.evidenceComplete ? "已提供" : "待核实"),
    ...handovers.pickups.map(row => "领取 · 原行 " + row.orderLineId + " · 型号 " + (row.itemGroupId ?? "待核实")
      + " · " + row.quantity + " 件 · " + at(row.pickedUpAt) + " · 待还 " + (row.pendingReturnQuantity ?? "待核实")),
    ...(handovers.consumptions ?? []).map(row => "原单消耗 · 原行 " + row.orderLineId + " · 型号 " + row.itemGroupId + " · " + row.quantity + " 件"),
    ...handovers.returns.map(row => "归还 · 原行 " + row.orderLineId + " · 型号 " + (row.itemGroupId ?? "待核实") + " · " + row.quantity + " 件 · " + at(row.returnedAt)),
    ...handovers.warehouseReceipts.map(row => "仓库实收 · 型号 " + row.itemGroupId + " · " + row.quantity + " 件 · " + at(row.receivedAt))].join("\n") });
  sections.push({ key: "usage", title: "原单使用量", text: !review.usage ? "使用量依据待核实。"
    : [cycleUsageStatus(review.usage),
      ...review.usage.intervals.map(row => ["原行 " + row.orderLineId + " · 型号 " + row.itemGroupId + " · " + row.fieldCode,
        at(row.startAt) + " 至 " + at(row.endAt), row.baseline + " → " + row.current + " · 原用量 " + row.delta + " " + row.unit,
        row.sequence == null ? cycleUnassignedUsage(row.unassignedReason) : "原期次 " + row.sequence,
        row.corrected ? "已核原修正" : "原检查读数"].join("\n"))].join("\n") });
  sections.push({ key: "periods", title: "原账期与终止影响", text: review.periods.length ? review.periods.map(row => [
    "期次 " + row.sequence, at(row.startAt) + " 至 " + at(row.endAt),
    row.phase === "future" ? "后续区间" : row.phase === "current" ? "当前区间" : row.phase === "elapsed" ? "已过区间" : "区间状态待核实",
    row.termination === "stopped" ? "本期停开，原账单与收退记录保留。" : row.termination === "cut_short" ? "期内结束，沿原单核费。" : "",
    row.billId && "原账单 " + row.billId].filter(Boolean).join("\n")).join("\n\n") : "本次未返回账期依据。" });
  if (!financial) {
    sections.push({ key: "financial", title: "原单费用与资金", text: "本次未提供费用与资金复核依据，请核对当前权限和原单。" });
    return sections;
  }
  const debt = financial.enterpriseDebt;
  const debtText = !debt ? "企业债权依据待核实。" : debt.status === "unverified" ? "原企业债权待核实。"
    : debt.status === "not_applicable" ? "本单不适用企业账期债权。"
    : ["原企业应收 " + money(debt.receivable), "原企业授信占用 " + money(debt.reserved),
      "原单企业应收登记 " + flag(debt.settlementRecorded), "企业账依据版本 " + debt.basisVersion].join("\n");
  sections.push({ key: "financial", title: "原单费用与待办", text: [
    "原单当前应付 " + money(closeout?.payable), "原单未付 " + money(closeout?.outstanding), "原单超收待处理 " + money(closeout?.excess),
    "费用待核 " + flag(closeout?.feeReviewPending), "原服务待执行 " + flag(checks?.originalServicesPending),
    "押金或预授权待处理 " + flag(checks?.securityPending),
    "已进入但未出账的期次 " + (checks?.unbilledPeriods == null ? "待核实" : checks.unbilledPeriods.length ? checks.unbilledPeriods.join(" · ") : "无"),
    debtText, "终止费用按冻结约定人工核对，费用核减与实际退款分别查看。",
    "交回复核登记后，原单的收退款、保障和企业债权继续逐项办理。"].join("\n") });
  sections.push({ key: "charges", title: "原费用行", text: Array.isArray(financial.charges) ? financial.charges.map(row => [
    row.code, row.type, money(row.amount), row.recordedAt && at(row.recordedAt)].filter(Boolean).join(" · ")).join("\n") || "本次未列费用行。" : "原费用行待核实。" });
  sections.push({ key: "cash", title: "原单收退记录", text: Array.isArray(financial.settlement.transactions)
    ? financial.settlement.transactions.map(row => cycleCashLabel(row, value => at(value)) + " · " + money(row.amount)).join("\n") || "本次未列原单收退记录。" : "原单收退记录待核实。" });
  return sections;
}
