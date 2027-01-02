/** 本人通知和撤回沿原协议条款。交回、终止登记及资金结果分别查原件。 */
import { useState } from "react";
import type { RentalCycleAgreement } from "@rental-os/rental-core/clients/website";
import { useSite } from "../SiteContext";
import { readTime } from "../waitlist/DemandEditor";
import { cycleDate } from "./CycleDetails";
import type { PersonalTermination } from "./useCycleConfirmation";

export function PersonalCycleTermination({ view, disabled, submit }: {
  view: RentalCycleAgreement; disabled: boolean; submit(input: PersonalTermination): Promise<void>;
}) {
  const { language } = useSite(), en = language === "en";
  const [returnAt, setReturnAt] = useState(""), [reason, setReason] = useState(""), [accepted, setAccepted] = useState(false), [error, setError] = useState("");
  const at = (value: string) => cycleDate(value, view.plan.timeZone, en);
  const notices = view.termination?.notices;
  const known = Array.isArray(notices) && notices.every(row => Number.isSafeInteger(row.revision) && row.revision >= 3 && row.revision <= view.revision)
    && new Set(notices.map(row => row.revision)).size === notices.length;
  const active = known ? notices.filter(row => !row.recorded && !row.withdrawn) : [];
  const ended = known && notices.some(row => row.recorded);
  const mayNotice = known && !ended && active.length === 0 && view.status === "active" && !!view.orderId && !!view.confirmedAt
    && !!view.progress?.effectiveEndAt && ["ready_for_pickup", "renting", "return_inspection", "settling", "completed"].includes(view.orderStatus ?? "");
  const mayWithdraw = known && active.length === 1 && !ended && view.status === "active" && !!view.orderId;
  const send = async () => {
    if (disabled || !accepted || (!mayNotice && !mayWithdraw)) return;
    setError("");
    try {
      const explanation = reason.trim();
      if (!explanation || explanation.length > 400) throw new Error(en ? "Enter a reason of up to 400 characters." : "请填写原因，最多400字。");
      if (mayWithdraw) await submit({ action: "termination_withdraw", noticeRevision: active[0].revision, reason: explanation });
      else {
        const requestedReturnAt = readTime(returnAt, view.plan.timeZone);
        if (!(Date.parse(requestedReturnAt) >= Date.parse(view.confirmedAt!) && Date.parse(requestedReturnAt) < Date.parse(view.progress!.effectiveEndAt)))
          throw new Error(en ? "Choose a return time from agreement confirmation up to the current agreed end." : "申请交回时间须从原确认时间起，且早于当前约定结束时间。");
        await submit({ action: "termination_notice", requestedReturnAt, reason: explanation });
      }
    } catch (failure) { setError(failure instanceof Error ? failure.message : en ? "Review the original agreement." : "请核对原协议。"); }
  };
  return <section className="wait-item">
    <h3>{en ? "Early termination notice" : "提前终止通知"}</h3>
    <p>{view.plan.terms.termination}</p>
    <p>{en ? "A notice records your request. Review physical returns, termination review, charges, refunds and security separately on the original order. Return applies under the original terms; buyout is unavailable."
      : "通知记录本人意愿。实际交回、终止复核、费用、退款与保障请沿原单分别核对。按原约定归还，买断尚未配置。"}</p>
    {!known ? <p role="status">{en ? "Notice history is unavailable or inconsistent. Read the agreement again." : "本版通知记录缺失或待核，请重新读取协议。"}</p>
      : notices.map(row => <div className="wait-item" key={row.revision}>
        <strong>{en ? "Notice revision" : "通知修订"} {row.revision} · {row.recorded ? (en ? "Return review recorded" : "已登记交回复核")
          : row.withdrawn ? (en ? "Notice withdrawn" : "通知已撤回") : (en ? "Awaiting store review" : "通知待门店复核")}</strong>
        <p>{en ? "Notified" : "通知登记"} · {at(row.notifiedAt)}</p>
        <p>{en ? "Requested return" : "申请交回"} · {at(row.requestedReturnAt)}</p><p>{row.reason}</p>
        {row.withdrawn && <p>{en ? "Withdrawal revision" : "撤回修订"} {row.withdrawn.revision} · {at(row.withdrawn.recordedAt)} · {row.withdrawn.reason}</p>}
        {row.recorded && <><p>{en ? "Review revision" : "复核登记修订"} {row.recorded.revision} · {at(row.recorded.recordedAt)}</p>
          <p>{en ? "Full return recorded at" : "整单归还登记"} · {at(row.recorded.returnRecordedAt)}</p>
          <p>{en ? "Original source digest" : "原来源摘要"} · {row.recorded.sourceHash ?? (en ? "Pending verification" : "待核实")}</p></>}
      </div>)}
    {known && !notices.length && <p>{en ? "No notices as of this review." : "截至核对时点暂无终止通知。"}</p>}
    {active.length > 1 && <p role="alert">{en ? "Conflicting notice evidence. Read the original record again." : "通知依据冲突，请重新读取原记录。"}</p>}
    {(mayNotice || mayWithdraw) && <>
      {mayNotice && <label>{en ? "Requested return time" : "申请交回时间"} · {view.plan.timeZone}
        <input type="datetime-local" step="1" value={returnAt} disabled={disabled}
          onChange={event => { setReturnAt(event.target.value); setAccepted(false); }} /></label>}
      <label>{en ? "Reason (up to 400 characters)" : "原因（最多400字）"}<textarea value={reason} maxLength={400} disabled={disabled}
        onChange={event => { setReason(event.target.value); setAccepted(false); }} /></label>
      <label className="wait-check"><input type="checkbox" checked={accepted} disabled={disabled} onChange={event => setAccepted(event.target.checked)} />
        {en ? "I reviewed the frozen terms and confirm this notice action. Outstanding order obligations remain subject to review."
          : "我已核对冻结条款并确认本次通知操作，原单未结事项继续逐项核对。"}</label>
      <button type="button" className="button button-outline" disabled={disabled || !accepted || !reason.trim() || mayNotice && !returnAt}
        onClick={() => void send()}>{mayWithdraw ? (en ? "Withdraw this notice" : "撤回本次通知") : (en ? "Submit termination notice" : "提交终止通知")}</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
