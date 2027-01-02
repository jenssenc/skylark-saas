/** 员工按当前任务原修订核后续原件，通知状态与检查、案件分别呈现。 */
import type { DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { dispatch } from "../../api/dispatch";
import { itemTitle, manifestMatches, time } from "./presentation";

export type TaskFollowUp = Awaited<ReturnType<typeof dispatch.followUp>>;
type Incident = NonNullable<DispatchRouteDetail["incident"]>;
const states = { available: "原件可核对", pending: "依据待核", restricted: "当前范围受限" };
const notificationStates: Record<NonNullable<TaskFollowUp["notifications"]["original"]>["status"], string> = {
  draft: "未发送草稿", queued: "待发送", sent: "服务商已受理", delivery_pending: "等待回执",
  delivered: "已送达", delivery_failed: "投递失败", failed: "发送失败", delivery_uncertain: "结果未知",
  simulated: "模拟", simulation_failed: "模拟失败"
};
const incidentDeliveryStates: Record<TaskFollowUp["notifications"]["incidentDelivery"], string> = {
  unverified: "本次异常投递待核", queued: "本次异常通知已入队", accepted: "本次异常通知已受理",
  delivered: "本次异常通知已送达", failed: "本次异常通知投递失败", unknown: "本次异常通知结果未知"
};
const channels = { sms: "短信", email: "邮件", wechat: "微信", app_push: "应用推送" };

export function followUpOptions(route: DispatchRouteDetail, stop: number) {
  if (!manifestMatches(route)) return [];
  const manifest = route.preview.manifest![stop - 1];
  if (!manifest) return [];
  const seen = new Set<number>();
  return [route.returnIncident, route.incident].flatMap(incident => {
    const revision = incident?.revision;
    if (!incident || revision === undefined || !Number.isSafeInteger(revision) || revision < 1 || revision > route.revision
      || seen.has(revision) || ["missing", "damage", "lost"].includes(incident.kind)
      && !incident.affected?.some(part => manifest.items.some(item => item.allocationId === part.allocationId))) return [];
    // 仅异常原修订持有发生站序，历史异常继续沿原号查询。
    const originalStop = route.action === "incident" && route.revision === revision ? route.stop : undefined;
    const physical = ["missing", "damage", "lost"].includes(incident.kind);
    const atOriginalStop = ["refused", "absent", "address", "window"].includes(incident.kind);
    if (!physical && originalStop !== undefined && (atOriginalStop ? stop !== originalStop
      : route.plan.stops[stop - 1].source.direction === "outbound" && stop < originalStop)) return [];
    seen.add(revision);
    return [{ revision, title: "核对原异常后续 · 修订 " + revision }];
  });
}

export function followUpMatches(value: TaskFollowUp, route: DispatchRouteDetail, incident: Incident, stop: number, notificationId?: string) {
  const source = route.plan.stops[stop - 1]?.source, manifest = route.preview.manifest?.[stop - 1];
  if (!manifestMatches(route) || !source || !manifest || !value || value.routeId !== route.routeId
    || value.revision !== route.revision || value.planRevision !== route.planRevision || value.state !== route.state
    || value.locationId !== route.plan.locationId || value.stop !== stop || !Number.isFinite(Date.parse(value.observedAt))
    || value.source?.orderId !== source.orderId || value.source.kind !== source.kind
    || value.source.direction !== source.direction || value.source.occurrenceId !== source.occurrenceId
    || value.incident?.revision !== incident.revision || value.incident.kind !== incident.kind || value.incident.reference !== incident.reference
    || !Number.isSafeInteger(value.incident.stop) || value.incident.stop < 1 || value.incident.stop > route.plan.stops.length + 1
    || route.action === "incident" && route.revision === incident.revision && value.incident.stop !== route.stop
    || !Number.isFinite(Date.parse(value.incident.occurredAt)) || !value.incident.operationId
    || value.notifications?.scope !== "order"
    || ![value.inspection, value.claims, value.notifications].every(part => part && Object.prototype.hasOwnProperty.call(states, part.state)
      && Array.isArray(part.reasons)) || !Array.isArray(value.inspection.references) || !Array.isArray(value.claims.references)
    || value.inspection.state === "restricted" && (value.inspection.references.length > 0 || value.inspection.canRecord)
    || value.claims.state === "restricted" && value.claims.references.length > 0
    || !Array.isArray(value.items) || !value.items.length) return false;
  const { notifications } = value, { reference, original } = notifications;
  if (!Object.prototype.hasOwnProperty.call(incidentDeliveryStates, notifications.incidentDelivery)
    || original && (!notifications.canRead || notifications.state !== "available"
      || !Number.isFinite(Date.parse(original.createdAt))
      || original.id !== (notificationId ?? reference?.notificationId))) return false;
  // 仅正式原异常绑定可自动回读，同单历史通知仍沿明确输入的原号核对。
  if (reference) {
    if (!original || reference.routeId !== route.routeId || reference.planRevision !== route.planRevision
      || !Number.isSafeInteger(reference.revision) || reference.revision < value.incident.revision
      || reference.revision > route.revision
      || reference.incidentRevision !== value.incident.revision || reference.incidentOperationId !== value.incident.operationId
      || reference.stop !== stop || reference.orderId !== source.orderId || reference.notificationId !== original.id
      || reference.recipientScope !== "order_contact" || typeof reference.operationId !== "string" || !reference.operationId.trim()
      || !Number.isFinite(Date.parse(reference.recordedAt)) || original.eventCode !== "dispatch.incident"
      || original.channel !== "sms") return false;
  } else if (notifications.incidentDelivery !== "unverified") return false;
  const physical = ["missing", "damage", "lost"].includes(incident.kind);
  const affected = physical ? incident.affected?.filter(part => manifest.items.some(item => item.allocationId === part.allocationId)) : undefined;
  if (physical && (!affected || affected.length !== value.items.length)
    || !physical && manifest.items.length !== value.items.length) return false;
  const seen = new Set<string>();
  return value.items.every(item => {
    const original = manifest.items.find(row => row.allocationId === item.allocationId);
    if (!original || seen.has(item.allocationId) || original.orderLineId !== item.orderLineId
      || original.itemGroupId !== item.itemGroupId || original.assetId !== item.assetId || original.sourceQuantity !== item.sourceQuantity
      || !Number.isSafeInteger(item.quantity) || item.quantity <= 0 || item.quantity > original.quantity
      || item.quantity !== (physical ? affected?.find(part => part.allocationId === item.allocationId)?.quantity : original.quantity)) return false;
    seen.add(item.allocationId);
    return true;
  });
}

export function presentFollowUp(value: TaskFollowUp, zone: string) {
  const at = (date: string) => time(date, zone);
  const describe = (part: TaskFollowUp["inspection"] | TaskFollowUp["claims"] | TaskFollowUp["notifications"]) => [
    states[part.state], ...part.reasons.map(reason => reason === "此为原订单通知引用，不能据此证明本次运输异常已通知；送达只核原渠道回执"
      ? "原渠道回执及其与本次异常的关联须分别核对。" : reason)
  ];
  const { original: notification, reference } = value.notifications;
  return {
    stop: value.stop, incidentRevision: value.incident.revision, canReadNotification: value.notifications.canRead,
    facts: ["原订单 " + value.source.orderId, "原路线 " + value.routeId + " · 修订 " + value.revision,
      "原异常操作号 " + value.incident.operationId + " · 异常修订 " + value.incident.revision,
      "原异常发生站序 " + value.incident.stop, "本次核对站序 " + value.stop,
      "异常发生 " + at(value.incident.occurredAt), "本次查询 " + at(value.observedAt)].join("\n"),
    items: value.items.map(item => ({ id: item.allocationId, text: itemTitle(item) })),
    inspection: [...describe(value.inspection),
      ...(value.inspection.canRecord ? ["可沿原订单核对检查办理条件。"] : []),
      ...value.inspection.references.flatMap(row => [
        "原检查 " + row.inspectionId + " · 修订 " + row.revision + " · " + (row.stage === "pickup" ? "领取检查" : "归还检查"),
        row.role === "baseline" ? "异常前或同刻基线" : "异常后原交接检查", "检查地点 " + row.locationId,
        ...row.items.map(item => ["异常原分配 " + item.sourceAllocationId, "检查实际分配 " + item.allocationId,
          "型号 " + item.itemGroupId, "单件 " + (item.assetId ?? "—"), "本批数量 " + item.quantity].join("\n"))
      ])].join("\n"),
    claims: [...describe(value.claims), ...(value.claims.sourceVersion ? ["原案件来源版本 " + value.claims.sourceVersion] : []),
      ...value.claims.references.flatMap(row => ["原检查 " + row.inspectionId + " · 异常序号 " + (row.exceptionIndex + 1),
        "检查实际分配 " + row.allocationId + " · 本批数量 " + row.quantity,
        row.caseId ? "原案件 " + row.caseId + " · 修订 " + (row.caseRevision ?? "待核实") : "尚未关联案件",
        "案件状态 " + (row.caseState === "open" ? "处理中" : row.caseState === "closed" ? "已结案" : "待核实"),
        ...(row.canRegister ? ["可沿原订单核对归案条件。"] : [])])].join("\n"),
    notification: [...describe(value.notifications),
      "异常与通知关联 " + (reference ? "已核回原异常与站点" : "原异常关联待核"),
      incidentDeliveryStates[value.notifications.incidentDelivery],
      ...(reference ? ["原通知操作号 " + reference.operationId, "通知依据路线修订 " + reference.revision,
        "通知依据派单修订 " + reference.planRevision, "通知接收范围 原订单联系人",
        "异常通知关联登记 " + at(reference.recordedAt)] : []),
      ...(notification ? ["原通知 " + notification.id,
      "原事件 " + (notification.eventCode === "dispatch.incident" ? "运输异常通知" : notification.eventCode), "原渠道 " + (channels[notification.channel] ?? "待核实"),
      "原通知日志状态 " + (notificationStates[notification.status] ?? "待核实"), "原登记时间 " + at(notification.createdAt),
      "本次异常的受理与送达须核对原异常关联和渠道凭据。"] : [])].join("\n")
  };
}
