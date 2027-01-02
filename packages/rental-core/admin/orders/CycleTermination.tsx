/** 提前终止复核绑定原通知、整单交回及来源摘要。原号恢复复用协议操作日志，财务待办沿原单保留。 */
import { useEffect, useRef, useState } from "react";
import { useLocale } from "@rental-os/platform-admin/locale";
import { ActionButton, Alert, Checkbox, ListSection, RecordDetailStack, RecordDisclosure, RecordFacts } from "@rental-os/platform-admin/ui";
import type { RentalCycleAgreement, RentalCycleReceipt, RentalCycleTerminationReview } from "@rental-os/rental-core";
import { cycleCashLabel, cycleUnassignedUsage, cycleUsageStatus } from "@rental-os/rental-core/clients/staff";
import { cycleTime } from "./CyclePlan";
import { OrderMoney } from "./OrderDetailSummary";
import type { useCycleOperation } from "./useCycleOperation";

type Props = { view: RentalCycleAgreement; operation: ReturnType<typeof useCycleOperation>; current(): boolean;
  disabled: boolean; onComplete(result: RentalCycleReceipt): Promise<void> };
export function CycleTermination({ view, operation, current, disabled, onComplete }: Props) {
  const { t, locale } = useLocale();
  const [review, setReview] = useState<RentalCycleTerminationReview>();
  const [busy, setBusy] = useState(false), [checked, setChecked] = useState(false), [outstanding, setOutstanding] = useState(false);
  const [error, setError] = useState("");
  const lifetime = useRef({ active: true, sequence: 0 });
  useEffect(() => {
    lifetime.current.active = true;
    const hidden = () => {
      if (!document.hidden) return;
      lifetime.current.sequence++;
      setReview(undefined); setChecked(false); setOutstanding(false); setBusy(false); setError("");
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      lifetime.current.active = false; lifetime.current.sequence++;
    };
  }, []);
  const at = (value: string | null | undefined) => value ? cycleTime(value, view.plan.timeZone, locale) ?? t("待核实") : t("待核实");
  const mayReview = () => current() && view.status === "active" && !!view.orderId && operation.allowed("termination_record");
  const live = (sequence: number) => lifetime.current.active && sequence === lifetime.current.sequence && mayReview() && !document.hidden;
  const notices = view.termination?.notices;
  const read = async () => {
    operation.check("termination_record");
    const value = await operation.protect(() => operation.api.terminationReview({ agreementId: view.agreementId, revision: view.revision, planHash: view.planHash }));
    if (value.agreementId !== view.agreementId || value.revision !== view.revision || value.planHash !== view.planHash
      || value.orderId !== view.orderId || value.currency !== view.currency || value.terms !== view.plan.terms.termination
      || value.orderStatus !== view.orderStatus || !Number.isFinite(Date.parse(value.scheduledEndAt))
      || !/^[a-f0-9]{64}$/.test(value.sourceHash) || !/^[a-f0-9]{64}$/.test(value.basisVersion)
      || !Number.isFinite(Date.parse(value.observedAt)) || value.mode !== "return" || value.buyout !== "not_configured"
      || typeof value.canRecord !== "boolean" || !Array.isArray(value.periods) || !value.handovers
      || !Array.isArray(value.handovers.pickups) || !Array.isArray(value.handovers.returns) || !Array.isArray(value.handovers.warehouseReceipts)
      || value.canRecord && (!value.notice || value.notice.recorded || value.notice.withdrawn || !value.returnRecordedAt
        || value.remainingQuantity !== 0 || !value.handovers.evidenceComplete
        || !Number.isSafeInteger(value.notice.revision) || value.notice.revision < 3 || value.notice.revision > view.revision))
      throw new Error(t("终止依据已变化或缺失，请重新读取协议。"));
    return value;
  };
  const preview = async () => {
    if (disabled || busy || !mayReview()) return;
    const sequence = ++lifetime.current.sequence;
    setReview(undefined); setChecked(false); setOutstanding(false); setError(""); setBusy(true);
    try { const value = await read(); if (live(sequence)) setReview(value); }
    catch (failure) { if (live(sequence)) setError(failure instanceof Error ? failure.message : t("终止依据已变化或缺失，请重新读取协议。")); throw failure; }
    finally { if (lifetime.current.active && sequence === lifetime.current.sequence) setBusy(false); }
  };
  const record = async () => {
    if (disabled || busy || !mayReview() || !review?.canRecord || !review.notice || !checked || !outstanding) return;
    const sequence = ++lifetime.current.sequence, original = review;
    setBusy(true); setError("");
    try {
      const latest = await read();
      if (!live(sequence)) return;
      if (!latest.canRecord || latest.sourceHash !== original.sourceHash || latest.basisVersion !== original.basisVersion
        || latest.notice?.revision !== original.notice!.revision) {
        setReview(undefined); setChecked(false); setOutstanding(false);
        throw new Error(t("终止依据已变化或缺失，请重新读取协议。"));
      }
      const input = { agreementId: view.agreementId, revision: view.revision, planHash: view.planHash,
        operationId: crypto.randomUUID(), noticeRevision: original.notice!.revision, sourceHash: original.sourceHash,
        confirmContractReview: true as const, acknowledgeOutstanding: true as const };
      const result = await operation.run({ reference: { action: "termination_record", operationId: input.operationId,
        agreementId: input.agreementId, revision: input.revision, planHash: input.planHash, orderId: original.orderId,
        noticeRevision: input.noticeRevision, sourceHash: input.sourceHash },
        check() { if (!live(sequence) || !checked || !outstanding) throw new Error(t("周期协议范围已变化")); },
        send: () => operation.api.terminationRecord(input) });
      if (live(sequence)) { setReview(undefined); await onComplete(result); }
    } catch (failure) {
      if (live(sequence)) { setReview(undefined); setChecked(false); setOutstanding(false);
        setError(failure instanceof Error ? failure.message : t("办理结果待核，请查询原操作")); }
      throw failure;
    } finally { if (lifetime.current.active && sequence === lifetime.current.sequence) setBusy(false); }
  };
  return <ListSection title={t("提前终止通知与复核")}>
    <RecordDetailStack>
      <p>{view.plan.terms.termination}</p>
      <p>{t("通知、整单交回和终止复核分别登记。收退款、押金与企业债权请沿原单逐项核对。")}</p>
      {!Array.isArray(notices) ? <Alert type="warning" title={t("本版未提供终止通知记录，请核对原单。")} />
        : notices.length === 0 ? <p>{t("截至核对时点暂无终止通知。")}</p> : notices.map(row => <RecordDisclosure key={row.revision}
          title={t(row.recorded ? "已登记交回复核" : row.withdrawn ? "通知已撤回" : "通知待复核") + " · " + row.revision}>
          <RecordFacts items={[
            { key: "revision", label: t("通知修订"), value: row.revision },
            { key: "notified", label: t("通知登记时间"), value: at(row.notifiedAt) },
            { key: "requested", label: t("本人申请交回时间"), value: at(row.requestedReturnAt) },
            { key: "reason", label: t("原因"), value: row.reason, wide: true },
            ...(row.withdrawn ? [{ key: "withdrawn", label: t("撤回通知记录"), value: [row.withdrawn.revision, at(row.withdrawn.recordedAt), row.withdrawn.reason].join(" · "), wide: true }] : []),
            ...(row.recorded ? [
              { key: "recorded", label: t("终止复核登记"), value: [row.recorded.revision, at(row.recorded.recordedAt)].join(" · ") },
              { key: "return", label: t("整单归还登记"), value: at(row.recorded.returnRecordedAt) },
              { key: "hash", label: t("来源摘要"), value: row.recorded.sourceHash, wide: true }
            ] : [])
          ]} />
        </RecordDisclosure>)}
      {mayReview() && <ActionButton label={t("核对提前终止依据")} variant="secondary" disabled={disabled || busy}
        onAction={preview} />}
      {error && <Alert type="warning" title={error} />}
      {review && mayReview() && <>
        <TerminationFacts review={review} at={at} />
        {!review.canRecord && <Alert type="warning" title={t("当前依据尚不可登记，请核对有效通知、整单交回和剩余实物。")} />}
        {review.canRecord && <>
          <Checkbox checked={checked} disabled={disabled || busy} onChange={event => setChecked(event.target.checked)}>
            {t("已核对冻结终止条款、实际交回、用量、服务及原费用依据")}</Checkbox>
          <Checkbox checked={outstanding} disabled={disabled || busy} onChange={event => setOutstanding(event.target.checked)}>
            {t("已确认原欠费、退款、押金和企业债权继续按原单办理")}</Checkbox>
          <ActionButton label={t("登记交回复核")} disabled={disabled || busy || !checked || !outstanding} onAction={record} />
        </>}
      </>}
    </RecordDetailStack>
  </ListSection>;
}

function TerminationFacts({ review, at }: { review: RentalCycleTerminationReview; at(value: string | null | undefined): string }) {
  const { t, locale } = useLocale();
  const financial = review.financial, closeout = financial?.settlement.closeout, checks = closeout?.checks, debt = financial?.enterpriseDebt;
  const money = (value: number | null | undefined) => value == null || !Number.isFinite(value)
    ? t("待核实") : <OrderMoney value={value} currency={review.currency} />;
  const yes = (value: boolean | null | undefined) => t(value == null ? "待核实" : value ? "有" : "无");
  return <RecordDetailStack>
    <RecordFacts items={[
      { key: "revision", label: t("原协议修订"), value: review.revision },
      { key: "observed", label: t("核对时点"), value: at(review.observedAt) },
      { key: "notice", label: t("通知修订"), value: review.notice?.revision ?? t("待核实") },
      { key: "return", label: t("整单归还登记"), value: at(review.returnRecordedAt) },
      { key: "left", label: t("待归还数量"), value: review.remainingQuantity ?? t("待核实") },
      { key: "end", label: t("当前约定结束时间"), value: at(review.scheduledEndAt) },
      { key: "timing", label: t("通知与交回次序"), value: t(review.noticeTiming === "before_return" ? "先通知后交回" : review.noticeTiming === "after_return" ? "交回后补通知" : "待核实") },
      { key: "mode", label: t("终止方式"), value: t("按原约定归还，买断尚未配置") },
      { key: "hash", label: t("来源摘要"), value: review.sourceHash, wide: true },
      { key: "basis", label: t("原依据版本"), value: review.basisVersion, wide: true }
    ]} />
    <RecordDisclosure title={t("实际交接明细")}><RecordFacts items={[
      ...review.handovers.pickups.map((row, index) => ({ key: "p" + index, label: t("领取") + " · " + at(row.pickedUpAt),
        value: [row.orderLineId, row.itemGroupId, row.quantity, t("待归还数量"), row.pendingReturnQuantity ?? t("待核实")].join(" · "), wide: true })),
      ...review.handovers.returns.map((row, index) => ({ key: "r" + index, label: t("归还") + " · " + at(row.returnedAt), value: [row.orderLineId, row.itemGroupId, row.quantity].join(" · "), wide: true })),
      ...review.handovers.warehouseReceipts.map((row, index) => ({ key: "w" + index, label: t("仓库实收") + " · " + at(row.receivedAt), value: [row.itemGroupId, row.quantity].join(" · "), wide: true })),
      ...(review.handovers.consumptions ?? []).map((row, index) => ({ key: "c" + index, label: t("已耗用"), value: [row.orderLineId, row.itemGroupId, row.quantity].join(" · "), wide: true }))
    ]} /></RecordDisclosure>
    <RecordDisclosure title={t("用量依据")}>
      <p>{cycleUsageStatus(review.usage, locale === "en-US")}</p>
      <RecordFacts items={(review.usage?.intervals ?? []).map((row, index) => ({ key: String(index), wide: true,
        label: [row.orderLineId, row.fieldCode, row.unit].join(" · "),
        value: [at(row.startAt) + " — " + at(row.endAt), row.baseline + " → " + row.current, t("用量") + " " + row.delta,
          row.sequence == null ? cycleUnassignedUsage(row.unassignedReason, locale === "en-US") : t("期次") + " " + row.sequence].join(" · ") }))} />
    </RecordDisclosure>
    <RecordDisclosure title={t("终止时的原账期")}><RecordFacts items={review.periods.map(row => ({ key: String(row.sequence), wide: true,
      label: t("期次") + " " + row.sequence,
      value: [at(row.startAt) + " — " + at(row.endAt), t(row.termination === "stopped" ? "履约已结束，停止新出账"
        : row.termination === "cut_short" ? "期内结束，沿原单核费" : row.phase === "future" ? "尚未进入" : row.phase === "current" ? "当前区间" : "区间已过"), row.billId].filter(Boolean).join(" · ") }))} /></RecordDisclosure>
    {!financial ? <Alert type="warning" title={t("原单财务依据受限或缺失，请按原权核对。")} /> : <>
      <RecordFacts items={[
        { key: "payable", label: t("原单当前应付"), value: money(closeout?.payable) },
        { key: "outstanding", label: t("原单未付"), value: money(closeout?.outstanding) },
        { key: "excess", label: t("原单超收待处理"), value: money(closeout?.excess) },
        { key: "fee", label: t("费用待核"), value: yes(closeout?.feeReviewPending) },
        { key: "services", label: t("原服务待执行"), value: yes(checks?.originalServicesPending) },
        { key: "security", label: t("押金或预授权待处理"), value: yes(checks?.securityPending) },
        { key: "unbilled", label: t("已进入但未出账的期次"), value: checks?.unbilledPeriods == null ? t("待核实") : checks.unbilledPeriods.length ? checks.unbilledPeriods.join(" · ") : t("无") },
        { key: "enterprise", label: t("企业债权沿原单核对"), value: yes(financial.enterpriseReceivable) }
      ]} />
      <p>{t("终止费用按冻结约定人工核对，费用核减与实际退款分别查看。")}</p>
      <RecordDisclosure title={t("原单企业债权依据")}>
        {!debt ? <p>{t("原企业债权依据待核实。")}</p>
          : debt.status === "unverified" ? <p>{t("原企业债权依据待核实。")}</p>
          : debt.status === "not_applicable" ? <p>{t("本单不适用企业账期债权。")}</p>
          : <RecordFacts items={[
            { key: "receivable", label: t("原企业应收"), value: money(debt.receivable) },
            { key: "reserved", label: t("原企业授信占用"), value: money(debt.reserved) },
            { key: "recorded", label: t("原单企业应收登记"), value: yes(debt.settlementRecorded) },
            { key: "version", label: t("企业账依据版本"), value: debt.basisVersion, wide: true }
          ]} />}
      </RecordDisclosure>
      <RecordDisclosure title={t("原费用行")}><RecordFacts items={financial.charges.map((row, index) => ({ key: String(index),
        label: [row.code, row.type, row.recordedAt && at(row.recordedAt)].filter(Boolean).join(" · "), value: money(row.amount), wide: true }))} /></RecordDisclosure>
      <RecordDisclosure title={t("原单收退记录")}><RecordFacts items={financial.settlement.transactions.map((row, index) => ({ key: String(index),
        label: cycleCashLabel(row, at), value: money(row.amount), wide: true }))} /></RecordDisclosure>
    </>}
  </RecordDetailStack>;
}
