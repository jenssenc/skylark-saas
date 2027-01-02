/** 周期经营沿订单实物、原变更和原服务逐项核对。只展示本次可见事实，阶段和核减均不替代交接与退款。 */
import { useLocale } from "@rental-os/platform-admin/locale";
import { Alert, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleProgress } from "@rental-os/rental-core";
import { cycleUnassignedUsage, cycleUsageStatus } from "@rental-os/rental-core/clients/staff";
import { SERVICE_EXECUTION_STATUS_LABELS } from "./orderDetailPresentation";
import { OrderMoney } from "./OrderDetailSummary";
import { cycleTime } from "./CyclePlan";

const changeLabels = { partial_line_cancel: "部分取消租赁行", service_cancel: "服务核减", post_pickup_exchange: "领取后换货" };
const phaseLabels = { future: "尚未进入", current: "当前区间", elapsed: "区间已过" };
const issueLabels = { issued: "已出账", scheduled: "尚未到出账时间", due: "待出账", review: "出账待核" };
const usageLabels = { incomplete: "读数或所属账期待核", recorded: "已有读数", not_applicable: "不适用" };
const reviewLabels = { pending: "待复核", approved: "已通过", rejected: "已拒绝" };
const adjustmentLabels = { ...reviewLabels, no_adjustment: "未见整单核减", direct: "按原约定直接核减" };
const possessionLabels = { in_use: "仍在租", exchanged: "已换出", partial_return: "分批交回", return_recorded: "整单归还登记" };
const exchangeLabels = { awaiting_review: "换货差额待审核", not_posted: "未核减费用", unresolved: "待核实", posted: "已记入原单" };

type Props = { view: RentalCycleAgreement; progress: RentalCycleProgress; financial: boolean };
export function CycleFulfillment({ view, progress, financial }: Props) {
  const { t, locale } = useLocale();
  const { handovers, changes, periods, usage, originalServices } = progress;
  const handoversComplete = progress.changesComplete && handovers.evidenceComplete;
  const final = financial ? view.settlement?.closeout : undefined;
  const checks = final?.checks;
  const early = final?.earlyReturn;
  const missing = t("待核实");
  const pending = (value?: boolean | null) => value == null ? missing : t(value ? "有" : "无");
  const at = (value: string) => cycleTime(value, view.plan.timeZone, locale) ?? missing;
  const money = (value?: number) => typeof value === "number" && Number.isFinite(value)
    ? <OrderMoney value={value} currency={view.currency} /> : missing;
  const period = (n: number) => t("期次") + " " + n;
  const range = (start: string, end: string) => at(start) + " — " + at(end);
  const qty = (model: string | undefined, quantity: number) => (model || missing) + " × " + quantity;
  const unbilled = checks?.unbilledPeriods;
  return <ListSection title={t("履约与交回核对")}>
    <RecordDetailStack>
      <RecordFacts items={[
        { key: "end", label: t("当前约定结束时间"), value: at(progress.effectiveEndAt) },
        ...(progress.pickupResumedAt ?? []).map((time, i) => ({ key: "resume" + i, label: t("恢复领取资格时间"), value: at(time) })),
        ...(final?.returnRecordedAt ? [{ key: "returned", label: t("整单归还登记"), value: at(final.returnRecordedAt) }] : []),
        ...(final?.cancelledAt ? [{ key: "cancelled", label: t("原单取消时间"), value: at(final.cancelledAt) }] : []),
        ...(final?.completedAt ? [{ key: "completed", label: t("原单完成时间"), value: at(final.completedAt) }] : []),
        ...(final ? [
          { key: "returns", label: t("尚有实物待归还"), value: pending(checks?.returnsPending) },
          { key: "service", label: t("原服务待执行"), value: pending(checks?.originalServicesPending) },
          { key: "security", label: t("押金或预授权待处理"), value: pending(checks?.securityPending) },
          { key: "unbilled", label: t("已进入但未出账的期次"), value: unbilled == null ? missing : unbilled.length ? unbilled.join("、") : t("无"), wide: true }
        ] : []),
        { key: "usage", label: t("用量依据"), value: checks?.usage && checks.usage !== usage?.state
          ? t(usageLabels[checks.usage] ?? "待核实") : cycleUsageStatus(usage, locale === "en-US") }
      ]} />
      {progress.orderRenewalPending && <Alert type="warning" title={t("原订单有待核续租，请先查原申请。认定生效前仍按原租期办理。")} />}
      {early === null && <Alert type="warning" title={t("提前归还费用依据不完整，请核对原单。")}/>}
      {early && <>
        <RecordFacts items={[
          { key: "adjustment", label: t("提前归还费用处理"), value: t(adjustmentLabels[early.status] ?? "待核实") },
          ...(early.suggestedAmount !== undefined ? [{ key: "suggested", label: t("建议核减"), value: money(early.suggestedAmount ?? undefined) }] : []),
          ...(early.maximumAmount !== undefined ? [{ key: "max", label: t("核减上限"), value: money(early.maximumAmount) }] : []),
          ...(early.status === "approved" || early.status === "direct" ? [{ key: "reduction", label: t("整单费用核减"), value: money(early.reduction) }] : []),
          ...(early.recordedAt ? [{ key: "at", label: t("核减记录时间"), value: at(early.recordedAt) }] : [])
        ]} />
        <p>{t("费用核减只调整应付，已退金额请查原退款记录。")}</p>
      </>}
      {!handoversComplete && <Alert type="warning"
        title={t("交接或变更记录不完整，请回原单核对待归还数量。")} />}
      <RecordDisclosure title={t("实际交接明细")}>
        {!handovers.pickups.length && !handovers.returns.length && !handovers.warehouseReceipts.length && !handovers.consumptions?.length
          && <p>{t("本次没有可核的交接明细。")}</p>}
        <RecordFacts items={[
          ...handovers.pickups.map((row, i) => ({ key: "in" + i, label: t("领取") + " · " + at(row.pickedUpAt), wide: true,
            value: [row.orderLineId, qty(row.itemGroupId, row.quantity), t("待归还数量") + " " + (handoversComplete ? row.pendingReturnQuantity ?? missing : missing)].join(" · ") })),
          ...(handovers.consumptions ?? []).map((row, i) => ({ key: "used" + i, label: t("已耗用"), wide: true,
            value: row.orderLineId + " · " + qty(row.itemGroupId, row.quantity) })),
          ...handovers.returns.map((row, i) => ({ key: "out" + i, label: t("归还") + " · " + at(row.returnedAt), wide: true,
            value: row.orderLineId + " · " + qty(row.itemGroupId, row.quantity) })),
          ...handovers.warehouseReceipts.map((row, i) => ({ key: "receipt" + i, label: t("仓库实收") + " · " + at(row.receivedAt),
            value: qty(row.itemGroupId, row.quantity), wide: true }))
        ]} />
      </RecordDisclosure>
      {handovers.pickups.length > 0 && !progress.possession?.length && <Alert type="warning" title={t("实物持有区间待核，请核对原交接记录。")}/>}
      {!!progress.possession?.length && <RecordDisclosure title={t("实物持有区间")}>
        <RecordFacts items={progress.possession.map((row, i) => ({ key: String(i), wide: true,
          label: [qty(row.itemGroupId, row.quantity), t(possessionLabels[row.outcome] ?? "待核实")].join(" · "),
          value: [row.orderLineId, row.until ? range(row.from, row.until) : at(row.from),
            row.receivedAt && t("仓库实收") + " " + at(row.receivedAt),
            row.firstPeriod && row.lastPeriod && (row.firstPeriod === row.lastPeriod ? period(row.firstPeriod)
              : period(row.firstPeriod) + " — " + period(row.lastPeriod))].filter(Boolean).join(" · ") }))} />
      </RecordDisclosure>}
      <RecordDisclosure title={t("当前账期与出账状态")}>
        <p>{t("区间按核对时点显示，交付和收款请分别查看原记录。")}</p>
        <RecordFacts items={periods.map(row => ({ key: String(row.sequence), label: [period(row.sequence),
          t(row.termination === "stopped" ? "履约已结束，停止新出账" : row.termination === "cut_short" ? "期内结束，沿原单核费" : phaseLabels[row.phase] ?? "待核实"),
          row.termination === "stopped" && row.issue !== "issued" ? undefined : t(issueLabels[row.issue] ?? "待核实")].filter(Boolean).join(" · "),
          value: [range(row.startAt, row.endAt), row.billId].filter(Boolean).join(" · "), wide: true }))} />
      </RecordDisclosure>
      {changes.map(({ changeId, type, sequence, exchange, exchangeAdjustment, amounts, appliedAt }) => <RecordDisclosure key={changeId}
        title={[sequence, t(changeLabels[type] ?? "待核实"), at(appliedAt)].join(" · ")}>
        <RecordFacts items={[
          { key: "change", label: t("原变更编号"), value: changeId, wide: true },
          ...(type === "post_pickup_exchange" ? [
            { key: "exchange", label: t("换出和换入型号"), value: exchange ? [exchange.orderLineId,
              qty(exchange.returnedItemGroupId, exchange.quantity) + " → " + qty(exchange.replacementItemGroupId, exchange.quantity)].join(" · ") : missing, wide: true },
            { key: "received", label: t("换出件入库时间"), value: exchange ? at(exchange.receivedAt) : missing }
          ] : []),
          ...(financial && amounts ? [
            { key: "extra", label: t(type === "post_pickup_exchange" ? "换货申请补差" : "变更新增应付"), value: money(amounts.additional) },
            { key: "refund", label: t(type === "post_pickup_exchange" ? "换货申请退差" : "变更应退"), value: money(amounts.refund) },
            { key: "deposit", label: t("押金变动"), value: money(amounts.depositDelta) },
            { key: "preauth", label: t("预授权变动"), value: money(amounts.preauthorizationDelta) }
          ] : []),
          ...(financial && type === "post_pickup_exchange" ? [
            { key: "posting", label: t("换货费用核对"), value: t(exchangeLabels[exchangeAdjustment?.status ?? "unresolved"] ?? "待核实") },
            ...(exchangeAdjustment?.status === "posted" ? [
              { key: "postedAt", label: t("换货费用入账时间"), value: at(exchangeAdjustment.recordedAt) },
              { key: "rentDelta", label: t("入账租金差额"), value: money(exchangeAdjustment.rentalDelta) },
              { key: "serviceDelta", label: t("入账服务差额"), value: money(exchangeAdjustment.serviceDelta) },
              { key: "totalDelta", label: t("费用净变化（收退另核）"), value: money(exchangeAdjustment.totalDelta) }
            ] : [])
          ] : [])
        ]} />
      </RecordDisclosure>)}
      {!!usage?.intervals.length && <RecordDisclosure title={t("原检查读数")}>
        <RecordFacts items={usage.intervals.map((row, i) => ({ key: String(i), wide: true,
          label: [row.sequence == null ? cycleUnassignedUsage(row.unassignedReason, locale === "en-US") : period(row.sequence), range(row.startAt, row.endAt)].join(" · "),
          value: [row.orderLineId, row.itemGroupId, row.fieldCode, row.baseline + " → " + row.current,
            t("用量") + " " + row.delta + " " + row.unit, row.corrected && t("已更正")].filter(Boolean).join(" · ") }))} />
      </RecordDisclosure>}
      {originalServices?.evidenceComplete !== true && <Alert type="warning" title={t("原报价服务执行情况待核")} />}
      {final && final.serviceReviews == null && <Alert type="warning" title={t("服务费用审核依据待核")} />}
      {originalServices?.items.map(service => {
        const review = final?.serviceReviews?.find(row => row.occurrenceId === service.occurrenceId);
        return <RecordDisclosure key={service.occurrenceId} title={[service.serviceId, service.occurrenceId,
          t(SERVICE_EXECUTION_STATUS_LABELS[service.executionStatus] ?? "待核实")].join(" · ")}>
          <RecordFacts items={[
            { key: "planned", label: t("原服务预约"), value: range(service.scheduledStartAt, service.scheduledEndAt), wide: true },
            { key: "site", label: t("服务地点"), value: service.serviceLocationId },
            { key: "quantity", label: t("报价量／现约定量／执行量"), value: [service.quotedQuantity, service.quantity, service.executedQuantity].join(" / ") },
            ...service.reductions.map(row => ({ key: "reduction" + row.sequence, label: t("核减数量") + " · " + at(row.appliedAt), value: row.quantity })),
            ...service.segments.map((row, i) => ({ key: "segment" + i, label: t("执行数量") + " · " + at(row.actualEndAt), value: row.quantity })),
            ...(review ? [{ key: "review", label: t("服务费用复核"), value: [t(reviewLabels[review.status] ?? "待核实"),
              review.reviewedAt && at(review.reviewedAt)].filter(Boolean).join(" · ") }] : []),
            ...(review?.status === "approved" ? [{ key: "reduced", label: t("核准费用减免"), value: money(review.reduction) }] : [])
          ]} />
        </RecordDisclosure>;
      })}
    </RecordDetailStack>
  </ListSection>;
}
