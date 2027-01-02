/** 本人订单的运输进度只读接点。当前会话和来源范围由原服务端复核。 */
import type { DispatchPersonalProgress } from "../src/transport-dispatch";
import type { RentalMiniProgramClientPorts } from "./miniprogram/ports";

/** 官网和客户小程序只展示原单已核时点。旧版响应、证据冲突及无记录分别处理，不从预约推算计租。 */
export function presentPersonalCarrier(view: DispatchPersonalProgress, en = false) {
  const c = view.carrier;
  const rows: { label: string; at: string }[] = [];
  const unavailable = () => ({ rows: [], pending: true, summary: en
    ? "Shipment progress is unavailable. Check the original order with the merchant."
    : "暂时无法核对寄送进度，请与商户核对本单。" });
  if (!c || view.appointment || view.stops.length) return unavailable();
  const { billingStage, dispatchedAt, signedAt, dueAt, handedOffAt, warehouseReceivedAt } = c;
  const timeline = [dispatchedAt, signedAt, handedOffAt, warehouseReceivedAt];
  if ([...timeline, dueAt].some(at => at !== null && (typeof at !== "string" || !Number.isFinite(Date.parse(at))))
    || timeline.some((at, i) => at !== null && i > 0 && (!timeline[i - 1] || Date.parse(at) < Date.parse(timeline[i - 1]!)))
    || handedOffAt && signedAt && Date.parse(handedOffAt) === Date.parse(signedAt)
    || dueAt && (!signedAt || Date.parse(dueAt) <= Date.parse(signedAt))) return unavailable();
  const add = (at: string | null, zh: string, english: string) => { if (at) rows.push({ label: en ? english : zh, at }); };
  add(dispatchedAt, "商户发出", "Dispatched");
  add(signedAt, "客户签收", "Signed for");
  add(dueAt, "约定交寄期限", "Return shipment due");
  add(handedOffAt, "退回揽收", "Collected by the return carrier");
  add(warehouseReceivedAt, "仓库验收", "Received and inspected");
  let summary: string;
  if (billingStage === "unverified") summary = en ? "Some shipment records need verification. Check billing with the merchant."
    : "部分交接凭据待核，请与商户确认计租状态。";
  else if (billingStage === "not_recorded" && !rows.length) summary = en ? "No dispatch has been recorded yet." : "本单尚无发运记录。";
  else if (billingStage === "awaiting_signature" && dispatchedAt && !signedAt) summary = en
    ? "Shipped. Rental starts when delivery is signed for." : "已发出，核实签收后开始计租。";
  else if (billingStage === "started" && signedAt && !handedOffAt) summary = en
    ? "Rental started at delivery. Keep your return pickup receipt." : "已从签收时起计租。退回时请保留揽收凭证。";
  else if (billingStage === "stopped" && handedOffAt) summary = warehouseReceivedAt
    ? (en ? "Billing stopped at return pickup. The warehouse has inspected the return." : "退回揽收时已止租，仓库已验收。")
    : (en ? "Billing stopped at return pickup. Awaiting warehouse inspection." : "退回揽收时已止租，包裹在途，待仓库验收。");
  else return unavailable();
  return { rows, pending: billingStage === "unverified", summary };
}

const path = (orderId: string, changeId?: string) => "/orders/" + encodeURIComponent(orderId) + "/dispatch"
  + (changeId === undefined ? "" : "?appointmentChangeId=" + encodeURIComponent(changeId));

export function createRentalMiniProgramDispatchApi({ request }: RentalMiniProgramClientPorts) {
  return {
    progress: (orderId: string) => request<DispatchPersonalProgress>(path(orderId), { replayAfterRefresh: false }),
    appointmentOriginal: (orderId: string, changeId: string) =>
      request<DispatchPersonalProgress>(path(orderId, changeId), { replayAfterRefresh: false })
  };
}

export function createRentalWebsiteDispatchClient(authedJson: <T>(path: string, init?: RequestInit) => Promise<T>) {
  return {
    progress: (orderId: string) => authedJson<DispatchPersonalProgress>(path(orderId), { cache: "no-store" }),
    appointmentOriginal: (orderId: string, changeId: string) =>
      authedJson<DispatchPersonalProgress>(path(orderId, changeId), { cache: "no-store" })
  };
}
