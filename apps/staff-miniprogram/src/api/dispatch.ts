/** 员工只执行当前获派的路线。提交前保留原操作定位，未知结果仅回读原收据。 */
import { createRentalStaffDispatchApi, type DispatchDecision, type DispatchExecution, type DispatchReceipt,
  type DispatchReliefAcceptance, type DispatchReliefDecline, type DispatchRouteDetail } from "@rental-os/rental-core/clients/staff";
import { cachedContext, inCurrentLocation } from "../core/context";
import { request } from "../core/http";
import { can, currentSession } from "../core/session";
import { readRequiredStorage, removeStorage, STORAGE_KEYS, writeRequiredStorage } from "../core/storage";

export const dispatch = createRentalStaffDispatchApi({ request });
export const routeIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type TaskEvent = DispatchDecision | DispatchExecution | DispatchReliefAcceptance | DispatchReliefDecline;
export type TaskAction = TaskEvent["action"];
export const actionNames: Record<TaskAction, string> = {
  accept: "接单", decline: "拒单", depart: "确认装载出发", arrive: "登记到场", handover: "核对本站交接",
  incident: "登记异常", backhaul: "中止并返仓", warehouse: "核对回仓", relief_accept: "核对实物并接管", relief_decline: "拒绝本次接管安排"
};
type Pending = Pick<TaskEvent, "routeId" | "expectedRevision" | "action" | "operationId">;
export type TaskReceipt = Exclude<DispatchReceipt, { status: "unknown" }> & { referenceCleanupPending?: true };

export function canExecuteDispatch() {
  const session = currentSession();
  return !!session?.user.id && !!session.currentWorkspaceId && !!session.tenant.tenantId && !session.user.mustChangePassword
    && can("rental-core:dispatch:view") && can("rental-core:dispatch:execute") && can("rental-os:order:view");
}
export function canVisitSite(site: string) {
  return canExecuteDispatch() && inCurrentLocation(site) && !!cachedContext()?.locations.some(item => item.id === site);
}
export function taskStorage(site: string) {
  const session = currentSession();
  if (!session || !canVisitSite(site)) throw new Error("本人或调度地点已变化，请重新读取");
  return STORAGE_KEYS.actionKeys + ":dispatch:" + JSON.stringify([session.tenant.tenantId, session.currentWorkspaceId, session.user.id, site]);
}
export function pendingDispatch(site: string) {
  const ref = readRequiredStorage(taskStorage(site)) as Pending | undefined;
  if (ref === undefined) return;
  if (!ref || Object.keys(ref).length !== 4 || !routeIdPattern.test(ref.routeId) || !/^[A-Za-z0-9_-]{1,128}$/.test(ref.operationId)
    || !Number.isSafeInteger(ref.expectedRevision) || ref.expectedRevision < 1 || !Object.prototype.hasOwnProperty.call(actionNames, ref.action))
    throw new Error("本地点的原调度操作号无法核实，请保留本机记录");
  return ref;
}
export function isTaskDriver(route: DispatchRouteDetail) {
  return (route.execution?.plan ?? route.plan).driverId === currentSession()?.user.id;
}
export function isReliefReceiver(route: DispatchRouteDetail) {
  return route.state === "incident" && route.action === "relief_assign" && route.relief?.plan.driverId === currentSession()?.user.id;
}
export function canReadTask(route: DispatchRouteDetail, site: string, routeId: string) {
  return canVisitSite(site) && route.routeId === routeId && route.plan?.routeId === routeId && route.plan.locationId === site
    && (isTaskDriver(route) || isReliefReceiver(route)) && route.revision >= route.planRevision && route.planRevision > 0
    && Number.isSafeInteger(route.stop) && route.stop >= 1 && route.stop <= route.plan.stops.length + 1;
}
export function ownsTask(route: DispatchRouteDetail, site: string, routeId: string) {
  return canReadTask(route, site, routeId) && isTaskDriver(route);
}
function send(command: TaskEvent) {
  if (command.action === "relief_accept") return dispatch.acceptRelief(command);
  if (command.action === "relief_decline") return dispatch.declineRelief(command);
  if (command.action === "accept" || command.action === "decline") return dispatch.decide(command);
  return dispatch.execute(command);
}
export async function handleDispatch(site: string, current: () => boolean, request: { command: TaskEvent } | { recover: string }): Promise<TaskReceipt> {
  const key = taskStorage(site);
  const check = () => {
    if (!current() || taskStorage(site) !== key) throw new Error("员工、地点或调度权限已变化，请重新核对");
  };
  check();
  const pending = pendingDispatch(site);
  let ref: Pending, result: DispatchReceipt;
  if ("command" in request) {
    if (pending) throw new Error("已有提交待核，请先查询原操作");
    // 仅在确认联网后交出动作。派发后断线保留原号，重连只进入原结果读取。
    await new Promise<void>((resolve, reject) => wx.getNetworkType({
      success: value => value.networkType === "none"
        ? reject(new Error("当前未联网，本次调度动作未提交。请联网后重新读取原任务再确认。")) : resolve(),
      fail: () => reject(new Error("暂时无法确认网络，本次调度动作未提交。请联网后重新读取原任务再确认。"))
    }));
    check();
    if (pendingDispatch(site)) throw new Error("已有提交待核，请先查询原操作");
    const { routeId, expectedRevision, action, operationId } = request.command;
    ref = { routeId, expectedRevision, action, operationId };
    writeRequiredStorage(key, ref);
    check();
    result = await send(request.command);
  } else {
    if (!pending || request.recover !== pending.operationId) throw new Error("原提交定位已变化，请重新读取");
    ref = pending;
    result = await dispatch.original(ref.operationId);
  }
  check();
  if (result.status === "unknown" || result.operationId !== ref.operationId || result.action !== ref.action
    || (result.status === "committed" ? result.id !== ref.routeId || result.revision !== ref.expectedRevision + 1
      : result.status !== "rejected" || !result.message))
    throw new Error("办理结果待核，请保留原操作号继续查询");
  try {
    if (JSON.stringify(pendingDispatch(site)) === JSON.stringify(ref)) {
      removeStorage(key);
      if (!pendingDispatch(site)) return result;
    }
  } catch {
    // 服务端原结果已明确。本机读取或清理失败须保留该结果，并继续阻止新的未知提交。
  }
  return { ...result, referenceCleanupPending: true };
}
