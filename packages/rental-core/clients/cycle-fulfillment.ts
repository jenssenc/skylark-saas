/** 官网与小程序只使用当前可见的周期原件。交回与入库分别展示，不用履约状态推算收款或释放占用。 */
import type { RentalCycleAgreement, RentalCycleProgress } from "../src/recurring-rental";
import { cycleRescheduleProposalId, cycleRescheduleTerm } from "./cycle-reschedule";

/** 这里只决定是否显示试算入口。正式报价、资格、授权窗与库存仍由原交易复核。 */
export function cycleRenewalEnd(view?: RentalCycleAgreement) {
  if (view?.status !== "active" || view.plan.enterprisePayer || !view.orderId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,190}$/.test(view.orderId)
    || (view.orderStatus !== "ready_for_pickup" && view.orderStatus !== "renting")
    || view.rescheduleProposal || !Array.isArray(view.renewals) || view.review && view.review !== "allocation_pending" || view.funding?.pending !== false) return;
  // 缩期已冲回的原账仍占用期号，续租不能把它当作尚未出账的新一期。
  if (!Array.isArray(view.bills) || view.bills.some(b => b.termination === "stopped")) return;
  const progress = view.progress;
  if (!progress?.changesComplete || !progress.handovers.evidenceComplete || progress.orderRenewalPending
    || progress.changes.some(change => change.type === "partial_line_cancel")) return;
  // 每次已核换货也有一笔换出交回。不能把换出件当成部分退租，或把不完整的换货当成已替换。
  const exchanges = progress.changes.filter(change => change.type === "post_pickup_exchange");
  if (exchanges.some(change => !change.exchange) || progress.handovers.returns.length !== exchanges.length) return;
  const term = cycleRescheduleTerm(view);
  if (!term) return;
  let end = term.endAt;
  for (const row of view.renewals) {
    if (row.agreementId !== view.agreementId || row.orderId !== view.orderId || row.originalEndAt !== end) return;
    if (row.status === "effective" && Date.parse(row.effectiveAt ?? "") <= Date.parse(view.observedAt)
      && Date.parse(row.newEndAt) > Date.parse(end)) end = row.newEndAt;
    else if (row.status !== "cancelled" && row.status !== "expired") return;
  }
  return progress.effectiveEndAt === end && Date.parse(end) > Date.parse(view.observedAt) ? end : undefined;
}

type Usage = NonNullable<RentalCycleProgress["usage"]>;

/** 旧回执只提供合并状态，不从部分明细推断其余读数齐全。 */
export function cycleUsageStatus(usage: Usage | undefined, en = false) {
  if (usage?.state === "not_applicable") return en ? "Not applicable" : "不适用";
  if (usage?.state === "recorded") return en ? "Readings recorded" : "已有读数";
  if (usage?.readingsComplete === true) return en ? "Readings complete. Verify the billing period." : "读数齐全，账期归属待核";
  return en ? "Verify the readings and billing period" : "读数或账期归属待核实";
}

export function cycleUnassignedUsage(reason: Usage["intervals"][number]["unassignedReason"], en = false) {
  switch (reason) {
    case "before_term": return en ? "Before the first period. Unassigned." : "首期开始前，未分配到账期";
    case "after_term": return en ? "After the last period. Unassigned." : "末期结束后，未分配到账期";
    case "term_boundary": return en ? "Partly outside the rental term. Unassigned." : "部分用量在约定租期外，未分配到账期";
    case "cross_period": return en ? "Spans billing periods. Usage has not been split." : "跨越多个账期，用量尚未拆分";
    default: return en ? "Period unverified" : "账期归属待核";
  }
}

type Section = { title: string; lines: string[] };
export function cycleFulfillment(view: RentalCycleAgreement, at: (time: string) => string, en = false,
  money?: (amount: number) => string): Section[] {
  if (view.status !== "active") return [];
  const label = (zh: string, english: string) => en ? english : zh;
  const missing = label("待核实", "Unverified");
  const parts: Section[] = [];
  const section = (title: string, lines: string[]) => { if (lines.length) parts.push({ title, lines }); };
  if (Array.isArray(view.reschedules) && view.reschedules.length) section(label("已生效的原单改期", "Applied original-order reschedules"),
    view.reschedules.flatMap(row => row.agreementId !== view.agreementId || row.orderId !== view.orderId
      || row.planHash !== view.planHash || !cycleRescheduleProposalId(row.proposalId) ? [missing] : [
      label("原变更", "Original change") + " · " + row.changeId + " · " + at(row.appliedAt),
      label("原租期", "Previous term") + " · " + at(row.originalStartAt) + " — " + at(row.originalEndAt),
      label("改期后租期", "Rescheduled term") + " · " + at(row.startAt) + " — " + at(row.endAt),
      ...(money ? [label("改期后应付", "Rescheduled payable") + " · " + money(row.payableAmount),
        label("租金增加", "Rent increase") + " · " + money(row.additionalAmount),
        label("租金核减", "Rent reduction") + " · " + money(row.refundReviewAmount)] : []),
      label("请按原单余额核对收退。原签约和原收据均保留。", "Check the order balance for payments and refunds. The original agreement and receipts remain available.")
    ]));
  const progress = view.progress;
  if (!progress) {
    // 企业用单人仅获得原协议和本人期次，不把受限投影说成无交接。
    if (view.orderStatus) section(label("履约与交回", "Fulfillment and returns"), [missing]);
    return parts;
  }
  const { handovers, changes, changesComplete, originalServices, usage } = progress;
  const line = (...fields: Array<string | number | undefined>) => fields.filter(value => value != null).join(" · ");
  const qty = (id: string | undefined, count: number) => (id || missing) + " × " + count;
  const period = (n: number) => label("第 " + n + " 期", "Period " + n);
  if (money && view.funding) section(label("此前周期分配更正", "Earlier period allocation corrections"),
    (view.corrections ?? []).filter(correction => correction.revision !== view.correction?.revision).flatMap(correction => [
      line(label("修订", "Revision"), correction.revision, label("原变更", "Order change"), at(correction.appliedAt),
        label("更正登记", "Correction recorded"), at(correction.recordedAt)),
      line(label("涉及期次合计", "Affected period total"), money(correction.originalRent), "→", money(correction.revisedRent)),
      ...correction.periods.filter(row => row.delta !== 0).map(row =>
        line(period(row.sequence), money(row.originalAmount), "→", money(row.amount)))
    ]));
  const closeout = money && view.funding ? view.settlement?.closeout : undefined;
  if (closeout) {
    const checks = closeout.checks;
    const early = closeout.earlyReturn;
    const decision = { no_adjustment: label("原单未记核减", "No reduction recorded"), pending: label("待审核", "Pending review"),
      approved: label("已核准", "Approved"), rejected:label("未核准", "Rejected"), direct:label("直接核减", "Direct reduction") };
    if (early !== undefined && money) section(label("整单提前归还费用", "Early return charges"), early ? [
      line(decision[early.status] ?? missing, early.recordedAt && at(early.recordedAt)),
      ...(early.suggestedAmount !== undefined ? [line(label("建议核减", "Proposed reduction"),
        early.suggestedAmount === null ? missing : money(early.suggestedAmount))] : []),
      ...(early.maximumAmount !== undefined ? [line(label("核减上限", "Reduction limit"), money(early.maximumAmount))] : []),
      ...(early.reduction !== undefined ? [line(label("原费用核减（实退另核）", "Reduction (verify refunds separately)"), money(early.reduction))] : [])
    ] : [missing]);
    const returnRent = closeout.returnRent;
    if (returnRent) {
      const status = {
        no_reduction: label("原费用未核减", "No charge reduction recorded"),
        awaiting_review: label("原费用待审核", "Charge review pending"),
        correction_pending: label("原费用已核减，周期分配待更正", "Charges reduced, with period correction pending"),
        corrected: label("周期分配已更正", "Period allocation corrected"),
        unverified: label("原费用或周期归属待核", "Charges or period assignment unverified")
      };
      section(label("提前归还的周期费用", "Period charges after early return"), [
        status[returnRent.status] ?? missing,
        line(label("整期停止新出账", "Periods with no further billing"), returnRent.stoppedPeriods.length
          ? returnRent.stoppedPeriods.map(period).join(en ? ", " : "、") : label("无", "None")),
        ...(returnRent.cutShortPeriod === undefined ? [] : [line(label("期内结束", "Ended during period"), period(returnRent.cutShortPeriod))]),
        ...(returnRent.correctionRevision === undefined ? [] : [line(label("更正修订", "Correction revision"), returnRent.correctionRevision)]),
        label("费用核减与退款分别核对原费用和原资金。", "Verify charge reductions and refunds against their respective original records.")
      ]);
    }
    const pending = (value?: boolean | null) => value == null ? missing : value ? label("有", "Yes") : label("无", "None");
    const unbilled = checks?.unbilledPeriods;
    section(label("结束时待办", "Closing checklist"), [
      ...(closeout.cancelledAt ? [line(label("订单取消", "Cancelled"), at(closeout.cancelledAt))] : []),
      ...(closeout.returnRecordedAt ? [line(label("整单归还登记", "Full return recorded"), at(closeout.returnRecordedAt))] : []),
      ...(closeout.completedAt ? [line(label("订单结算", "Order settled"), at(closeout.completedAt))] : []),
      line(label("待归还实物", "Items to return"), pending(checks?.returnsPending)),
      line(label("原服务待执行", "Outstanding services"), pending(checks?.originalServicesPending)),
      line(label("已进入但未出账", "Started periods without bills"), unbilled == null ? missing
        : unbilled.length ? unbilled.map(period).join(en ? ", " : "、") : label("无", "None")),
      line(label("押金或预授权待处理", "Deposit or preauthorization pending"), pending(checks?.securityPending))
    ]);
  }
  const phase = { future: label("尚未进入", "Upcoming"), current: label("当前区间", "Current"), elapsed: label("区间已过", "Elapsed") };
  const issue = { issued: label("已出账", "Billed"), scheduled: label("未到出账时间", "Scheduled"),
    due: label("待出账", "Ready to bill"), review: label("出账待核", "Billing under review") };
  section(label("当前租期与出账", "Current term and billing"), [
    line(label("约定结束", "Agreed end"), at(progress.effectiveEndAt)),
    ...(view.renewals ?? []).flatMap(r => r.status === "cancelled" && r.supersededAt
      ? [line(label("原续约申请已被替换", "Renewal request replaced"), at(r.confirmedAt), "→", at(r.supersededAt))] : []),
    ...(progress.orderRenewalPending ? [label("原订单有待核续租，请先查原申请。", "Check the pending renewal on the original order first.")] : []),
    ...progress.periods.map(row => line(period(row.sequence), at(row.startAt) + " – " + at(row.endAt),
      row.termination === "stopped" ? label("履约结束，停止新出账", "Rental ended; no new billing") : row.termination === "cut_short"
        ? label("期内结束，费用按原单核对", "Ended during this period; check the order charges") : phase[row.phase] ?? missing,
      row.termination === "stopped" && row.issue !== "issued" ? undefined : issue[row.issue] ?? missing))
  ]);
  const complete = handovers.evidenceComplete && changesComplete;
  const outcome = { in_use: label("仍在租", "In use"), exchanged: label("换出", "Exchanged"),
    partial_return: label("分批交回", "Returned in part"), return_recorded: label("整单归还登记", "Full return recorded") };
  section(label("实物使用区间", "Item possession"), (progress.possession ?? []).map(row =>
    line(row.orderLineId, qty(row.itemGroupId,row.quantity), at(row.from) + (row.until ? " – " + at(row.until) : ""), outcome[row.outcome],
      row.firstPeriod && (row.firstPeriod === row.lastPeriod ? period(row.firstPeriod) : line(period(row.firstPeriod),row.lastPeriod && period(row.lastPeriod))))));
  section(label("实物交接", "Item handovers"), [
    ...(!complete ? [label("交接依据不完整，待还数量待核实", "Incomplete handover records. Outstanding quantities need verification.")] : []),
    ...handovers.pickups.map(row => line(label("领取", "Collected"), at(row.pickedUpAt), row.orderLineId, qty(row.itemGroupId, row.quantity),
      label("待还 ", "To return ") + (complete ? row.pendingReturnQuantity ?? missing : missing))),
    ...(handovers.consumptions ?? []).map(row => line(label("耗材出库", "Consumables issued"), row.orderLineId, qty(row.itemGroupId, row.quantity))),
    ...handovers.returns.map(row => line(label("交回", "Returned"), at(row.returnedAt), row.orderLineId, qty(row.itemGroupId, row.quantity))),
    ...handovers.warehouseReceipts.map(row => line(label("仓库实收", "Warehouse receipt"), at(row.receivedAt), qty(row.itemGroupId, row.quantity)))
  ]);
  const change = { partial_line_cancel: label("部分取消", "Partial cancellation"), service_cancel: label("服务核减", "Service reduction"),
    post_pickup_exchange: label("领取后换货", "Exchange after pickup") };
  section(label("原订单变更", "Order changes"), [
    ...(progress.pickupResumedAt ?? []).map(time=>line(label("恢复领取资格", "Pickup reinstated"),at(time))),
    ...(!changesComplete ? [label("原变更依据待核实", "Order change records need verification")] : []),
    ...((view.orderStatus === "ready_for_pickup" || view.orderStatus === "renting") && changes.some(row => row.type === "partial_line_cancel")
      ? [label("取货前已取消部分商品，续约前请与门店核对剩余商品和租金。",
        "Some items were cancelled before pickup. Check the remaining items and rent with the store before renewing.")] : []),
    ...changes.map(row => line(change[row.type] ?? missing, at(row.appliedAt), row.exchange && line(row.exchange.orderLineId,
      row.exchange.returnedItemGroupId + " → " + qty(row.exchange.replacementItemGroupId, row.exchange.quantity),
      label("换出件入库 ", "Returned item received ") + at(row.exchange.receivedAt))))
  ]);
  if (money && view.funding) section(label("换货原费用", "Exchange charges"), changes.flatMap(row=>{
    if (row.type!=="post_pickup_exchange") return [];
    const fee=row.exchangeAdjustment;
    return [line(at(row.appliedAt),row.exchange?.orderLineId,
      fee?.status==="posted" ? line(label("入账", "Posted"),at(fee.recordedAt),
        label("租金差额", "Rent change"),money(fee.rentalDelta),label("服务差额", "Service change"),money(fee.serviceDelta),
        label("费用净变化（收退另核）", "Net change (verify payments separately)"),money(fee.totalDelta))
        : fee?.status==="awaiting_review" ? label("换货差额待审核", "Exchange difference under review")
        : fee?.status==="not_posted" ? label("未核减费用", "No reduction posted") : missing)];
  }));
  const execution = { not_started: label("未开始", "Not started"), in_progress: label("执行中", "In progress"),
    completed: label("已完成", "Completed"), cancelled: label("已取消", "Cancelled"), failed: label("执行失败", "Failed"), no_show: label("未到场", "No show") };
  section(label("原报价服务", "Services on the quote"), [
    ...(!originalServices?.evidenceComplete ? [missing] : []),
    ...(originalServices?.items ?? []).flatMap(row => [line(row.serviceId, row.occurrenceId, execution[row.executionStatus] ?? missing,
      at(row.scheduledStartAt) + " – " + at(row.scheduledEndAt), label("报价量／现约定量／执行量 ", "Quoted / agreed / delivered ")
        + [row.quotedQuantity, row.quantity, row.executedQuantity].join(" / ")),
      ...row.reductions.map(r => line(label("核减", "Reduced"), at(r.appliedAt), r.quantity)),
      ...row.segments.map(r => line(label("已执行", "Delivered"), at(r.actualEndAt), r.quantity))])
  ]);
  if (closeout && money) {
    const statuses = { pending: label("待复核", "Under review"), approved: label("已通过", "Approved"), rejected: label("已拒绝", "Rejected") };
    section(label("服务费用复核", "Service fee review"), closeout.serviceReviews?.map(review => line(review.occurrenceId,
      statuses[review.status] ?? missing, review.reviewedAt && at(review.reviewedAt), review.status === "approved"
        ? label("核准减免（退款另核） ", "Approved reduction (verify refunds separately) ")
          + (review.reduction == null ? missing : money(review.reduction)) : undefined)) ?? [missing]);
  }
  if (usage?.state !== "not_applicable") section(label("用量记录", "Usage readings"), [
    ...(usage?.state === "recorded" ? [] : [cycleUsageStatus(usage, en)]),
    ...(usage?.intervals ?? []).map(r => line(r.sequence == null ? cycleUnassignedUsage(r.unassignedReason, en) : period(r.sequence),
      r.orderLineId, r.itemGroupId, r.fieldCode, at(r.startAt) + " – " + at(r.endAt), r.baseline + " → " + r.current,
      r.delta + " " + r.unit, r.corrected ? label("已更正", "Corrected") : undefined))
  ]);
  return parts;
}
