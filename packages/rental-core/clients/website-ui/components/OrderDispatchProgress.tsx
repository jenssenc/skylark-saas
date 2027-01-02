/** 本人按需核对原订单的最小运输投影。隐藏、切换主体及范围后撤下旧结果。 */
import { useEffect, useId, useRef, useState } from "react";
import { presentPersonalCarrier, type DispatchPersonalProgress } from "@rental-os/rental-core/clients/website";
import { dispatchApi } from "../data/authClient";
import { Package } from "./SiteIcon";

type Stop = DispatchPersonalProgress["stops"][number];
type Appointment = NonNullable<DispatchPersonalProgress["appointment"]>;
const states: Record<Stop["status"], [string, string]> = {
  scheduled: ["已安排", "Scheduled"], travelling: ["前往交接地点", "Travelling to the handover"],
  arrived: ["已到场，待交接", "Arrived, awaiting handover"], in_transit: ["回收在途", "Return in transit"],
  completed: ["本次运输已完成", "This transport is complete"], follow_up: ["待商户跟进", "Merchant follow-up required"]
};

const appointmentReasons: Record<string, [string, string]> = {
  "回收时点沿本次已生效更正确认，实际排车进度另行核对": ["回收时刻以本次生效的更正为准。", "This collection time reflects the confirmed change."],
  "配送预约依据待核，已核生效更正保留原更正号与生效时间": ["配送预约依据待核，已核生效更正保留原更正号与生效时间。", "Appointment evidence is pending verification. The verified correction reference and effective time are retained."],
  "原配送预约或生效更正收据待核，请沿原订单和已持有的更正号查询": ["原配送预约或生效更正收据待核，请沿原订单和已持有的更正号查询。", "The appointment or effective correction receipt needs verification. Check this order using the correction reference you already hold."],
  "原单未单列配送服务预约窗，实际配送安排沿原调度进度核对": ["原单未单列配送服务预约窗，实际配送安排沿原调度进度核对。", "This order has no separately recorded delivery service window. Review its transport progress for the arrangement."],
  "此为原更正生效时的预约，当前安排请读取本人订单最新进度": ["此为原更正生效时的预约，当前安排请读取本人订单最新进度。", "This is the appointment when the original correction took effect. Read current progress for the latest arrangement."]
};
const instant = (value: string) => new Date(value).toISOString().slice(0, 19).replace("T", " ") + " UTC";

function verifyProgress(value: DispatchPersonalProgress, orderId: string, changeId?: string) {
  if (value?.orderId !== orderId || !Array.isArray(value.stops)
    || new Set(value.stops.map(row => row.direction)).size !== value.stops.length
    || value.stops.some(row => !["outbound", "collection"].includes(row.direction)
      || row.previousPlanOnly !== undefined && (typeof row.previousPlanOnly !== "boolean" || row.previousPlanOnly && row.status !== "follow_up")
      || !Object.prototype.hasOwnProperty.call(states, row.status) || !Number.isFinite(Date.parse(row.plannedAt)))) throw new Error();
  const appointment = value.appointment;
  if (!appointment) { if (changeId) throw new Error(); return; }
  if (!["available", "unverified"].includes(appointment.state)
    || appointment.selection !== (changeId ? "original" : "current")
    || (changeId && appointment.changeId !== changeId)
    || !(appointment.changeId === null || typeof appointment.changeId === "string" && !!appointment.changeId)
    || !(appointment.changedAt === null || typeof appointment.changedAt === "string" && Number.isFinite(Date.parse(appointment.changedAt)))
    || !(appointment.addressChanged === null || typeof appointment.addressChanged === "boolean")
    || (appointment.collectionAt !== undefined && (appointment.state !== "available"
      || typeof appointment.collectionAt !== "string" || !Number.isFinite(Date.parse(appointment.collectionAt))))
    || !Array.isArray(appointment.reasons) || appointment.reasons.some(reason => typeof reason !== "string")
    || !Array.isArray(appointment.windows)
    || new Set(appointment.windows.map(row => row.occurrenceId)).size !== appointment.windows.length
    || appointment.windows.some(row => !row.occurrenceId || !row.serviceId || typeof row.name !== "string" || !row.name
      || !Number.isSafeInteger(row.quantity) || row.quantity <= 0
      || !Number.isFinite(Date.parse(row.scheduledStartAt)) || !Number.isFinite(Date.parse(row.scheduledEndAt))
      || Date.parse(row.scheduledStartAt) >= Date.parse(row.scheduledEndAt))
    || appointment.state === "unverified" && appointment.windows.length > 0) throw new Error();
}

function AppointmentFacts({ appointment, original, en }: { appointment?: Appointment; original?: boolean; en: boolean }) {
  return <div>
    <h3>{original ? (en ? "Appointment at the original correction" : "原更正生效时预约") : (en ? "Current appointment" : "当前预约")}</h3>
    {!appointment ? <p role="status">{en ? "This version provides no verified appointment evidence." : "当前版本未提供可核预约依据。"}</p> : <>
      {appointment.state === "unverified" && <p role="status">{en ? "Appointment evidence is pending verification." : "配送预约依据待核。"}</p>}
      <dl className="spec-list">
        <div><dt>{en ? "Correction reference" : "生效更正号"}</dt><dd>{appointment.changeId ?? (en ? "Not provided" : "未提供")}</dd></div>
        <div><dt>{en ? "Effective time" : "更正生效时刻"}</dt><dd>{appointment.changedAt ? instant(appointment.changedAt) : (en ? "Not provided" : "未提供")}</dd></div>
        <div><dt>{en ? "Address changed" : "是否更址"}</dt><dd>{appointment.addressChanged === null ? (en ? "Evidence not provided" : "更址依据未提供")
          : appointment.addressChanged ? (en ? "Changed" : "已更址") : (en ? "Unchanged in this correction" : "本次更正未更址")}</dd></div>
        {appointment.collectionAt && <div><dt>{en ? "Collection appointment" : "预约回收时刻"}</dt>
          <dd><time dateTime={appointment.collectionAt}>{instant(appointment.collectionAt)}</time><br />
            {en ? "Check transport progress for a scheduled route and the order for actual returns. The rental term and charges are unchanged."
              : "租期与费用不变。排车请看运输进度，实际交回请核对原订单。"}</dd></div>}
        {appointment.windows.map((row, index) => <div key={row.occurrenceId}>
          <dt>{index + 1}. {row.name}</dt><dd>{en ? "Service quantity " : "服务数量 "}{row.quantity}<br />
            <time dateTime={row.scheduledStartAt}>{instant(row.scheduledStartAt)}</time><br />
            {en ? "to " : "至 "}<time dateTime={row.scheduledEndAt}>{instant(row.scheduledEndAt)}</time></dd>
        </div>)}
      </dl>
      {appointment.state === "available" && !appointment.collectionAt && appointment.windows.length === 0 && !appointment.reasons.length &&
        <p>{en ? "No separate delivery service window was recorded." : "原单未单列配送服务预约窗。"}</p>}
      {Array.from(new Set(appointment.reasons)).map((reason, index) => <p key={index}>{appointmentReasons[reason]?.[en ? 1 : 0]
        ?? (en ? "Some appointment evidence needs verification with the merchant." : "部分预约依据仍须与商户核对。")}</p>)}
    </>}
  </div>;
}

export function OrderDispatchProgress({ orderId, current, en, shipped }: {
  orderId: string; current(): boolean; en: boolean; shipped: boolean
}) {
  const [view, setView] = useState<DispatchPersonalProgress>();
  const [original, setOriginal] = useState<Appointment>();
  const [changeId, setChangeId] = useState("");
  const [originalFailed, setOriginalFailed] = useState(false);
  const inputId = useId();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const [returned, setReturned] = useState(false);
  const version = useRef(0), active = useRef(false), running = useRef<number | undefined>(undefined);
  useEffect(() => {
    active.current = true;
    version.current++;
    setView(undefined); setOriginal(undefined); setChangeId(""); setOriginalFailed(false);
    setBusy(false); setFailed(false); setReturned(false);
    const leave = () => {
      version.current++;
      setView(undefined); setOriginal(undefined); setChangeId(""); setOriginalFailed(false);
      setBusy(false); setFailed(false); setReturned(true);
    };
    const hide = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      active.current = false; version.current++;
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
    };
  }, [orderId, current, shipped]);

  async function read(originalId?: string) {
    if (!active.current || running.current === version.current || document.hidden || !current()) return;
    const captured = ++version.current;
    const valid = () => active.current && !document.hidden && captured === version.current && current();
    running.current = captured;
    setBusy(true); setOriginal(undefined); setOriginalFailed(false); setReturned(false);
    if (!originalId) { setView(undefined); setFailed(false); }
    try {
      const result = originalId ? await dispatchApi.appointmentOriginal(orderId, originalId) : await dispatchApi.progress(orderId);
      if (!valid()) return;
      verifyProgress(result, orderId, originalId);
      if (!shipped && result.carrier) throw new Error();
      if (originalId) setOriginal(result.appointment);
      else { setView(result); setChangeId(result.appointment?.changeId ?? ""); }
    } catch (error) {
      if (valid()) {
        const status = (error as { status?: number; response?: { status?: number } })?.response?.status
          ?? (error as { status?: number })?.status;
        if (!originalId || [401, 403, 404].includes(status ?? 0)) {
          setView(undefined); setFailed(true);
        }
        if ([401, 403, 404].includes(status ?? 0)) setChangeId("");
        if (originalId) setOriginalFailed(true);
      }
    } finally {
      if (running.current === captured) running.current = undefined;
      if (valid()) setBusy(false);
    }
  }
  if (!current()) return null;
  const shipment = shipped && view ? presentPersonalCarrier(view, en) : undefined;
  return <section className="order-section" aria-busy={busy}>
    <h2><Package aria-hidden="true" />{shipped ? (en ? "Shipping and rental period" : "寄送与计租进度")
      : (en ? "Delivery appointments and progress" : "配送预约与回收进度")}</h2>
    {!shipped && <><p>{en ? "Review transport progress together with the original order’s handover and warehouse records."
      : "运输进度请结合原订单的实际交付、交回与仓库验收记录核对。"}</p>
    <p>{en ? "Appointments can be checked before a vehicle is assigned. Service quantities and windows describe the appointment; review each batch’s handover and exceptions in the order records."
      : "未排车也可核对预约。服务数量与时间窗沿原预约列示，各批实际交接与异常请核原订单记录。"}</p></>}
    <button type="button" className="button button-outline" disabled={busy} onClick={() => void read()}>
      {busy ? (en ? "Loading…" : "读取中…") : shipped
        ? (view ? (en ? "Refresh shipment" : "刷新寄送进度") : (en ? "View shipment" : "查看寄送进度"))
        : view ? (en ? "Refresh current appointment and progress" : "刷新当前预约与进度")
        : (en ? "Read current appointment and progress" : "读取当前预约与进度")}
    </button>
    {failed && <p role="alert">{en ? "Progress or access could not be verified. Read again with the original customer and service."
      : "运输进度或查看权限暂不可核对，请以原本人和所属服务重新读取。"}</p>}
    {returned && <p role="status">{en ? "Read progress again after returning to this page." : "返回页面后请重新读取运输进度。"}</p>}
    {shipment && <>
      <p role={shipment.pending ? "alert" : "status"}>{shipment.summary}</p>
      {shipment.rows.length > 0 && <dl className="spec-list">{shipment.rows.map(row => <div key={row.label}>
        <dt>{row.label}</dt><dd><time dateTime={row.at}>{instant(row.at)}</time></dd>
      </div>)}</dl>}
    </>}
    {!shipped && <>
    {view && <AppointmentFacts appointment={view.appointment} en={en} />}
    <form onSubmit={event => { event.preventDefault(); if (changeId.trim()) void read(changeId.trim()); }}>
      <label className="full-field" htmlFor={inputId}>{en ? "Original appointment correction reference" : "本人原预约更正号"}
        <input id={inputId} value={changeId} maxLength={191} disabled={busy} autoComplete="off" required
          onChange={event => { setChangeId(event.target.value); setOriginal(undefined); setOriginalFailed(false); }} />
      </label>
      <p>{en ? "Use a correction reference you already hold to review that effective appointment. Read the current appointment separately for the latest arrangement."
        : "沿已持有的更正号查看该次生效预约，最新安排请另读当前预约。"}</p>
      <button type="submit" className="button button-outline" disabled={busy || !changeId.trim()}>{en ? "Read original correction" : "核对原更正"}</button>
    </form>
    {originalFailed && <p role="alert">{en ? "This order’s original correction or access could not be verified. Check the original reference and read again."
      : "本单原更正或查看权限暂不可核对，请核原更正号后重新读取。"}</p>}
    {original && <AppointmentFacts appointment={original} original en={en} />}
    {view?.stops.length === 0 && <p role="status">{en ? "This order has no self-operated transport arrangement."
      : "当前原单尚无自营运输安排。"}</p>}
    {view && view.stops.length > 0 && <><h3>{en ? "Current transport progress" : "当前运输进度"}</h3><dl className="spec-list">{view.stops.map(stop => <div key={stop.direction}>
      <dt>{stop.direction === "outbound" ? (en ? "Delivery" : "送货") : (en ? "Collection" : "回收")}</dt>
      <dd>{stop.previousPlanOnly ? (en ? "Awaiting a new trip. The merchant will follow up." : "尚未重新排车，待商户跟进")
        : states[stop.status][en ? 1 : 0]}<br />
        {stop.previousPlanOnly ? (en ? "Previous planned arrival " : "上次计划到场 ")
          : stop.status === "follow_up" ? (en ? "Original planned arrival for this trip " : "该趟原计划到场 ")
          : (en ? "Planned arrival " : "计划到场 ")}
        <time dateTime={stop.plannedAt}>{instant(stop.plannedAt)}</time></dd>
    </div>)}</dl></>}
    </>}
  </section>;
}
