/** 来源点查的当前安排及办理限制。原路线引用须复核完整读权，原交易继续使用冻结来源。 */
import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { readDispatchDirectionOccupancy } from "./postgres-dispatch-occupancy";
import { dispatchClock, readDispatchRoute } from "./postgres-dispatch-storage";
import { DISPATCH_MANAGE, type DispatchOrigin, type DispatchOriginScheduling } from "./transport-dispatch";
import type { DispatchActor, DispatchTx } from "./transport-dispatch-access";

export async function readDispatchOriginScheduling(tx: DispatchTx, actor: DispatchActor,
  origin: DispatchOrigin): Promise<DispatchOriginScheduling | undefined> {
  const { source } = origin;
  if (source.kind !== "local") return;
  const observedAt = await dispatchClock(tx);
  const rows = await readDispatchDirectionOccupancy(tx, actor.tenantId, actor.workspaceId, source.orderId, source.direction);
  const status: DispatchOriginScheduling = {
    observedAt, occupancy: rows.length ? "occupied" : "clear",
    newAssignment: { status: "review_required", reasons: ["仍须按原单份额、服务、人车和容量核定本次排程"] },
    appointmentChange: { status: "review_required", reasons: ["仍须按原单版本、客户同意和原服务准备更正"] }
  };
  if (!actor.allowed(DISPATCH_MANAGE)) {
    status.newAssignment = { status: "blocked", reasons: ["当前主体缺少调度安排权限"] };
    status.appointmentChange = { status: "blocked", reasons: ["配送更正须有调度管理与原订单办理权限"] };
  } else if (!actor.allowed("rental-os:order:operate")) {
    status.appointmentChange = { status: "blocked", reasons: ["配送更正须有原订单办理权限"] };
  }
  if (!rows.length) {
    if (status.newAssignment.status === "review_required" && (origin.gaps.length || !origin.items.length))
      status.newAssignment = { status: "unverified", reasons: origin.gaps.length ? [...origin.gaps] : ["原方向待办实物份额待核"] };
    return status;
  }
  const blocked = "原订单当前方向已有调度安排，请沿获权原任务核对";
  status.newAssignment = { status: "blocked", reasons: [blocked] };
  status.appointmentChange = { status: "blocked", reasons: ["须先沿原任务处理当前安排，再准备原方向更正"] };
  const unverified = () => {
    status.occupancy = "unverified";
    status.newAssignment = { status: "unverified", reasons: ["原方向的当前安排与来源依据待核，请按原操作查回"] };
    status.appointmentChange = { status: "unverified", reasons: ["原方向安排待核，核清前保留原预约"] };
    return status;
  };
  if (rows.length !== 1) return unverified();
  const [row] = rows;
  try {
    const route = await readDispatchRoute(tx, actor, row.routeId);
    if (!route) return unverified();
    const stop = route.plan.stops[row.stop - 1];
    if (route.revision !== row.revision || route.planRevision !== row.planRevision || route.state !== row.state
      || !stop || stop.source.orderId !== source.orderId || stop.source.direction !== source.direction)
      return unverified();
    status.currentRoute = { routeId: route.routeId, revision: route.revision, planRevision: route.planRevision,
      stop: row.stop, state: route.state,
      reassignment: actor.managesRoute(route.createdBy) && (route.state === "assigned" || route.state === "accepted")
        ? "review_required" : "not_supported" };
  } catch (error) {
    if (error instanceof ServiceUnavailableException) return unverified();
    if (!(error instanceof NotFoundException) && !(error instanceof ForbiddenException)) throw error;
  }
  return status;
}
