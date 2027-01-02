/** 清点量只引用本趟冻结的原分配。异常及中止返仓逐项录入实际数量，仓库归还沿原站点操作。 */
import type { DispatchIncident, DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { serverNow } from "../../core/clock";
import { newKey } from "../../core/keys";
import { zoneSupported, zonedToInstant } from "../../core/time";
import { actionNames, type TaskAction, type TaskEvent } from "../../api/dispatch";
import { incidents, itemTitle, manifestItemsFor, reliefItems, taskActions } from "./presentation";

export type HandoverProof = { orderId: string; stop: number; stage: "pickup" | "return"; operationKey: string };
export const emptyEditor = () => ({ action: "" as TaskAction | "", title: "", reason: "", reference: "", custody: "", contactAttempt: "", positionReference: "",
  orderId: "", collection: false, date: "", time: "", seconds: "", editableTime: false, kind: "" as DispatchIncident["kind"] | "",
  incidentChoices: [] as Array<{ value: DispatchIncident["kind"] | ""; name: string }>,
  checks: [] as Array<{ id: string; title: string; quantity: number; checked: boolean; actual: string }>,
  returns: [] as Array<{ stop: number; orderId: string; reference: string }> });
export type Editor = ReturnType<typeof emptyEditor>;

function itemsFor(route: DispatchRouteDetail, action: TaskAction) {
  if (action === "relief_accept") return reliefItems(route) ?? [];
  // 后续故障只核原返仓或接管份额，不能恢复为最初的全量装载清单。
  const returning = route.returnLoad?.goods ?? (route.execution?.plan.mode === "return" ? route.execution.preview.goods : undefined);
  if (returning && (action === "backhaul" || action === "incident")) {
    const items = manifestItemsFor(route, returning);
    if (!items) throw new Error("返仓物品与原冻结清单无法核对，请重新读取任务");
    return items;
  }
  return (route.preview.manifest ?? []).flatMap((row, index) => {
    const visited = index + 1 < route.stop, outbound = route.plan.stops[index].source.direction === "outbound";
    if (action === "depart") return outbound ? row.items : [];
    if (action === "handover") return index + 1 === route.stop ? row.items : [];
    if (action !== "backhaul" && action !== "incident") return [];
    if (action === "incident" && route.state === "in_review" && index + 1 === route.stop) return row.items;
    return outbound !== visited ? row.items : [];
  });
}
export function editTask(route: DispatchRouteDetail, action: TaskAction, proofs: HandoverProof[]) {
  if (!taskActions(route).includes(action)) throw new Error("任务已变化，请重新读取");
  const editor = emptyEditor();
  editor.action = action;
  editor.title = actionNames[action];
  editor.editableTime = zoneSupported(route.preview.timeZone);
  editor.checks = itemsFor(route, action).map(row => ({ id: row.allocationId, quantity: row.quantity, checked: false, actual: "", title: itemTitle(row) }));
  if (action === "relief_accept") editor.positionReference = route.relief!.plan.positionReference;
  if (action === "handover") {
    const { source } = route.plan.stops[route.stop - 1];
    editor.orderId = source.orderId;
    editor.collection = source.direction === "collection";
    if (!editor.collection) editor.reference = proofs.find(row => row.stop === route.stop && row.orderId === source.orderId && row.stage === "pickup")?.operationKey ?? "";
    editor.title = editor.collection ? "现场回收签字" : "核对原交付";
  }
  if (action === "warehouse") editor.returns = route.plan.stops.flatMap(({ source }, index) => {
    if (source.direction !== "collection" || index + 1 >= route.stop) return [];
    const proof = proofs.find(row => row.stop === index + 1 && row.stage === "return" && row.orderId === source.orderId);
    return [{ stop: index + 1, orderId: source.orderId, reference: proof?.operationKey ?? "" }];
  });
  if (action === "incident") {
    editor.incidentChoices.push({ value: "", name: "请选择异常类型" });
    for (const kind of Object.keys(incidents) as Array<DispatchIncident["kind"]>) {
      if ((route.returnLoad || route.execution?.plan.mode === "return") && kind !== "vehicle" && kind !== "driver") continue;
      if ((kind === "refused" || kind === "absent") && route.state !== "in_review") continue;
      if (["missing", "damage", "lost"].includes(kind) && !editor.checks.length) continue;
      editor.incidentChoices.push({ value: kind, name: incidents[kind] });
    }
  }
  return editor;
}
function counted(editor: Editor) {
  return editor.checks.flatMap(row => {
    if (editor.action === "incident" && !row.actual.trim()) return [];
    const count = Number(row.actual);
    if (!/^\d+$/.test(row.actual.trim()) || !Number.isSafeInteger(count) || count < 0 || count > row.quantity)
      throw new Error("请按原分配逐行核对实际数量，不能超过本次份额");
    return count ? [{ allocationId: row.id, quantity: count }] : [];
  });
}
function timestamp(route: DispatchRouteDetail, editor: Editor) {
  const now = serverNow();
  if (!editor.date && !editor.time && !editor.seconds) return new Date(now).toISOString();
  if (!editor.editableTime || !editor.date || !editor.time || !/^\d{1,2}$/.test(editor.seconds) || Number(editor.seconds) > 59)
    throw new Error("请完整填写实际发生的日期、时间和秒数");
  const stamp = Date.parse(zonedToInstant(editor.date, editor.time, route.preview.timeZone)) + Number(editor.seconds) * 1000;
  if (!(stamp >= Date.parse(route.occurredAt) && stamp <= now)) throw new Error("实际时间须在上次事件与当前时刻之间");
  return new Date(stamp).toISOString();
}
export function buildTask(route: DispatchRouteDetail, editor: Editor, signature?: { operationId: string; fileId?: string }): TaskEvent {
  const { action, kind } = editor;
  if (!action || !taskActions(route).includes(action)) throw new Error("任务已变化，请重新读取");
  const reason = editor.reason.trim(), reference = editor.reference.trim();
  if (!reason || reason.length > 500) throw new Error("请填写本次办理依据或原因");
  const base = { operationId: newKey("dispatch"), expectedRevision: route.revision, routeId: route.routeId, reason,
    occurredAt: timestamp(route, editor), confirmed: true as const };
  if (action === "depart" || action === "handover") {
    if (editor.checks.some(row => !row.checked)) throw new Error("请逐项清点本次物品");
    const goods = itemsFor(route, action).map(({ allocationId, quantity }) => ({ allocationId, quantity }));
    if (action === "depart") return { ...base, action, loaded: goods };
    if (route.plan.stops[route.stop - 1].source.direction === "collection") {
      if (!signature?.fileId) throw new Error("请先请客户现场签字并核对原上传");
      return { ...base, action, operationId: signature.operationId, reference: signature.fileId, stop: route.stop, goods };
    }
    if (!reference) throw new Error("请先核对原订单领取或检查的操作号");
    return { ...base, action, stop: route.stop, goods, reference };
  }
  if (action === "accept" || action === "decline") return { ...base, action };
  if (action === "relief_decline") return { ...base, action, offerOperationId: route.relief!.operationId };
  if (action === "arrive") return { ...base, action, stop: route.stop };
  if (!reference) throw new Error("请填写本次凭证编号");
  if (action === "relief_accept") {
    const relief = route.relief!, goods = reliefItems(route);
    if (!goods || editor.checks.length !== goods.length || editor.checks.some((row, index) => !row.checked
      || row.id !== goods[index].allocationId || row.quantity !== goods[index].quantity)) throw new Error("请逐项清点本次接管物品与原安排数量");
    if (Date.parse(base.occurredAt) < Date.parse(relief.plan.startsAt)) throw new Error("尚未到原安排的接管时点，请核对原安排");
    return { ...base, action, reference, offerOperationId: relief.operationId, positionReference: relief.plan.positionReference,
      goods: goods.map(({ allocationId, quantity }) => ({ allocationId, quantity })) };
  }
  if (action === "warehouse") {
    if (editor.returns.some(row => !row.reference.trim())) throw new Error("请逐站核对原归还操作号");
    return { ...base, action, reference, returns: editor.returns.map(row => ({ stop: row.stop, reference: row.reference.trim() })) };
  }
  if (action === "backhaul") return { ...base, action, reference, goods: counted(editor) };
  const custody = editor.custody.trim(), contactAttempt = editor.contactAttempt.trim() || null, positionReference = editor.positionReference.trim();
  if (!kind || !editor.incidentChoices.some(row => row.value === kind) || !custody) throw new Error("请选择异常并说明实物保管情况");
  if ((kind === "refused" || kind === "absent") && !contactAttempt) throw new Error("请记录实际联系尝试");
  if ((kind === "vehicle" || kind === "driver") && !positionReference) throw new Error("请登记实际位置来源");
  const affected = counted(editor);
  if (["missing", "damage", "lost"].includes(kind) && !affected.length) throw new Error("请逐件说明涉及的原分配及数量");
  return { ...base, action, reference, custody, kind, contactAttempt, ...(positionReference && { positionReference }), ...(affected.length && { affected }) };
}
